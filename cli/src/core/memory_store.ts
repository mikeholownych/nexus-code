/**
 * Durable-memory operator control (docs/DURABLE_MEMORY_V1_4_2.md): bounded operator/project fact stores,
 * session working state and digests. Records use the strict memory_v1 codec; invalid input is quarantined
 * logically and never rewritten. Writes are owner-locked, canonical, redacted and atomic.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { flockSync } from "fs-ext-extra-prebuilt";
import { fsyncDirectoryDurably, writeFully } from "./durable_file.js";
import {
  containsHiddenFormat,
  decodeMemory,
  encodeMemory,
  type MemoryFact,
  type MemoryKind,
  type SessionDigest,
  type WorkingState,
} from "./memory_schema.js";
import { redactForPersistence } from "./persistence_protection.js";
import { initializeMemoryIgnore } from "./memory_initialize.js";
import { git as hardenedGit } from "../worktrunk/git.js";

export type MemoryTier = "global" | "project";
export type MemoryCategory = MemoryFact["category"];
export type MemorySource = MemoryFact["source"];
export type MemoryFactKind = "user" | "project";

export const MEMORY_LIMITS = Object.freeze({
  userBytes: 4096,
  projectBytes: 16384,
  workingBytes: 4096,
  digestBytes: 1536,
  projectPinBytes: 8192,
  globalPinBytes: 2048,
  projectEvictTargetBytes: 13926,
  archiveBytes: 1024 * 1024,
  staleEnvDays: 30,
  statementScalars: 400,
  scopePaths: 64,
  scopePathBytes: 512,
  sessionDigests: 10,
});

export class MemoryStoreError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "MemoryStoreError";
  }
}

export interface MemoryDiagnostic {
  readonly tier: MemoryTier | "session";
  readonly location: string;
  readonly code: string;
  readonly message: string;
}

export interface MemoryPaths {
  readonly home: string;
  readonly workspace: string;
  readonly userFacts: string;
  readonly projectFacts: string;
  readonly working: string;
  readonly sessionsDir: string;
  readonly projectArchive: string;
  readonly operatorArchive: string;
  readonly projectDeleteState: string;
  readonly operatorDeleteState: string;
  readonly projectTransaction: string;
  readonly operatorTransaction: string;
  readonly locksDir: string;
}

/** Resolve symlinks in the longest existing ancestor so coincident roots are detected even before `.nexus` exists. */
function canonicalLocation(target: string): string {
  const resolved = path.resolve(target);
  try { return fs.realpathSync(resolved); } catch {}
  const tail: string[] = [];
  let cursor = resolved;
  for (;;) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    tail.unshift(path.basename(cursor));
    cursor = parent;
    try { return path.join(fs.realpathSync(cursor), ...tail); } catch {}
  }
}

export function memoryPaths(workspace: string, homeDir: string, options: { resolveProject?: boolean } = {}): MemoryPaths {
  const ws = path.resolve(workspace);
  const home = path.resolve(homeDir);
  const memory = path.join(home, ".nexus", "memory");
  const project = path.join(ws, ".nexus", "memory");
  // When the workspace and operator home coincide (including through symlink aliases), keep project atomic metadata
  // distinct from the private operator journal/archive/transaction so the tier locks cannot race or reject recovery.
  // Global/untrusted callers skip canonical project resolution until trust is established.
  const sharedRoot = options.resolveProject === false ? false : canonicalLocation(memory) === canonicalLocation(project);
  return {
    home,
    workspace: ws,
    userFacts: path.join(memory, "user_facts.jsonl"),
    projectFacts: path.join(project, "facts.jsonl"),
    working: path.join(project, "working_state.json"),
    sessionsDir: path.join(project, "sessions"),
    projectArchive: sharedRoot ? path.join(project, "archive", "project-evicted.jsonl") : path.join(project, "archive", "evicted.jsonl"),
    operatorArchive: path.join(memory, "archive", "evicted.jsonl"),
    projectDeleteState: sharedRoot ? path.join(project, "delete_state.project.json") : path.join(project, "delete_state.json"),
    operatorDeleteState: path.join(memory, "delete_state.json"),
    projectTransaction: sharedRoot ? path.join(project, "transaction.project.json") : path.join(project, "transaction.json"),
    operatorTransaction: path.join(memory, "transaction.json"),
    locksDir: path.join(memory, "locks"),
  };
}

/** Opaque digest of the canonical destinations bound into revisions and recovery journals. */
export function storeDestinationIdentity(paths: MemoryPaths, tier: MemoryTier): string {
  const root = tier === "global" ? paths.home : paths.workspace;
  const canonical = (target: string): string => path.join(realRoot(root), path.relative(root, target));
  return createHash("sha256").update(JSON.stringify({
    schemaVersion: 1,
    tier,
    active: canonical(tier === "global" ? paths.userFacts : paths.projectFacts),
    archive: canonical(tier === "global" ? paths.operatorArchive : paths.projectArchive),
    deleteState: canonical(tier === "global" ? paths.operatorDeleteState : paths.projectDeleteState),
    transaction: canonical(tier === "global" ? paths.operatorTransaction : paths.projectTransaction),
  })).digest("hex");
}

export interface MemoryLoadResult {
  readonly userFacts: readonly MemoryFact[];
  readonly projectFacts: readonly MemoryFact[];
  readonly working: WorkingState | null;
  readonly digests: readonly SessionDigest[];
  readonly diagnostics: readonly MemoryDiagnostic[];
  readonly warnings: readonly string[];
  readonly trusted: boolean;
  readonly blocked: { readonly user: boolean; readonly project: boolean };
}

interface ReadResult {
  readonly status: "absent" | "invalid" | "ok";
  readonly bytes?: Buffer;
  readonly code?: string;
}

function inside(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

function realRoot(root: string): string {
  const resolved = path.resolve(root);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function contained(root: string, target: string): boolean {
  const base = realRoot(root);
  const resolved = path.resolve(target);
  if (!inside(path.resolve(root), resolved)) return false;
  try {
    return inside(base, fs.realpathSync(resolved));
  } catch {
    try {
      return inside(base, fs.realpathSync(path.dirname(resolved)));
    } catch {
      return false;
    }
  }
}

type DirectoryState = "ok" | "absent" | "escape" | "invalid";

/** Validate every existing component under the canonical root before reading or creating beneath it. */
function inspectContainedDirectory(root: string, dir: string): DirectoryState {
  const resolvedRoot = path.resolve(root);
  const resolvedDir = path.resolve(dir);
  if (!inside(resolvedRoot, resolvedDir)) return "escape";
  let cursor = resolvedRoot;
  try {
    const rootStat = fs.lstatSync(cursor);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return "invalid";
  } catch {
    return "invalid";
  }
  const relative = path.relative(resolvedRoot, resolvedDir);
  for (const part of relative ? relative.split(path.sep).filter(Boolean) : []) {
    cursor = path.join(cursor, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      return "invalid";
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return "escape";
    try {
      if (!inside(realRoot(root), fs.realpathSync(cursor))) return "escape";
    } catch {
      return "invalid";
    }
  }
  return "ok";
}

/** Create only missing components beneath verified, non-link ancestors inside the authorized root. */
function ensureContainedDirectory(root: string, dir: string): void {
  const resolvedRoot = path.resolve(root);
  const resolvedDir = path.resolve(dir);
  if (!inside(resolvedRoot, resolvedDir)) throw new MemoryStoreError("MEMORY_PATH_ESCAPE", "memory directory escapes its authorized root");
  const relative = path.relative(resolvedRoot, resolvedDir);
  let cursor = resolvedRoot;
  for (const part of relative ? relative.split(path.sep).filter(Boolean) : []) {
    cursor = path.join(cursor, part);
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory() || !contained(root, cursor)) {
        throw new MemoryStoreError("MEMORY_PATH_ESCAPE", "memory directory escapes its authorized root");
      }
    } catch (error) {
      if (error instanceof MemoryStoreError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new MemoryStoreError("MEMORY_WRITE_FAILED", "memory directory is not accessible");
      try {
        fs.mkdirSync(cursor, { mode: 0o700 });
      } catch {
        throw new MemoryStoreError("MEMORY_WRITE_FAILED", "memory directory could not be created");
      }
      if (!contained(root, cursor)) throw new MemoryStoreError("MEMORY_PATH_ESCAPE", "memory directory escapes its authorized root");
    }
  }
  if (!contained(root, dir)) throw new MemoryStoreError("MEMORY_PATH_ESCAPE", "memory directory escapes its authorized root");
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function privateMetadataSafe(stat: fs.Stats): boolean {
  const uidOk = typeof process.getuid !== "function" || stat.uid === process.getuid();
  return uidOk && (stat.mode & 0o077) === 0;
}

function privateMemoryParentSafe(root: string, file: string): boolean {
  const dir = path.dirname(file);
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory() || !privateMetadataSafe(stat)) return false;
    return contained(root, dir);
  } catch {
    return false;
  }
}

function readBoundedRegular(file: string, maxBytes: number, root: string, privatePolicy = false): ReadResult {
  let link: fs.Stats;
  try {
    link = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "absent" };
    return { status: "invalid", code: "MEMORY_UNREADABLE" };
  }
  if (link.isSymbolicLink() || !link.isFile() || link.nlink !== 1 || link.size > maxBytes) {
    return { status: "invalid", code: link.isSymbolicLink() ? "MEMORY_SYMLINK" : "MEMORY_FILE_INVALID" };
  }
  if (privatePolicy && (!privateMetadataSafe(link) || !privateMemoryParentSafe(root, file))) {
    return { status: "invalid", code: "MEMORY_PERMISSIONS_INVALID" };
  }
  if (!contained(root, file)) return { status: "invalid", code: "MEMORY_PATH_ESCAPE" };
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return { status: "invalid", code: "MEMORY_UNREADABLE" };
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== link.dev || opened.ino !== link.ino || opened.size > maxBytes) {
      return { status: "invalid", code: "MEMORY_IDENTITY_CHANGED" };
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > maxBytes || total !== opened.size) return { status: "invalid", code: "MEMORY_IDENTITY_CHANGED" };
    return { status: "ok", bytes: buf.subarray(0, total) };
  } catch {
    return { status: "invalid", code: "MEMORY_UNREADABLE" };
  } finally {
    fs.closeSync(fd);
  }
}

export function estimateFactTokens(statement: string): number {
  return Buffer.byteLength(statement, "utf8");
}

function secretFree(value: string): boolean {
  try {
    return redactForPersistence(value) === value;
  } catch {
    return false;
  }
}

function scrubFact(fact: MemoryFact): { fact: MemoryFact; unsafe: boolean } {
  const fields = [
    fact.statement,
    fact.scope_paths.join("\n"),
    JSON.stringify(fact),
  ];
  const unsafe = fields.some((field) => !secretFree(field));
  return { fact, unsafe };
}

function decodeFacts(kind: MemoryFactKind, file: string, root: string, limit: number, diagnostics: MemoryDiagnostic[], tier: MemoryTier) {
  // Operator facts are private (owner-only); project facts are intentionally shareable as Git-tracked files.
  const read = readBoundedRegular(file, limit, root, kind === "user");
  const location = tier === "global" ? "~/.nexus/memory/user_facts.jsonl" : ".nexus/memory/facts.jsonl";
  if (read.status === "absent") return { facts: [] as MemoryFact[], blocked: false };
  if (read.status === "invalid") {
    diagnostics.push({ tier, location, code: read.code ?? "MEMORY_FILE_INVALID", message: "record is quarantined; source left unchanged" });
    return { facts: [] as MemoryFact[], blocked: true };
  }
  try {
    const facts = decodeMemory(kind, read.bytes!);
    let blocked = false;
    for (const fact of facts) {
      if (scrubFact(fact).unsafe) {
        diagnostics.push({ tier, location, code: "MEMORY_SECRET", message: "sensitive record excluded from admission" });
        blocked = true;
      }
    }
    return { facts: blocked ? facts.filter((fact) => !scrubFact(fact).unsafe) : facts, blocked };
  } catch {
    diagnostics.push({ tier, location, code: "MEMORY_INVALID", message: "invalid memory_v1 record; source left unchanged" });
    return { facts: [] as MemoryFact[], blocked: true };
  }
}

function decodeSingle<K extends "working" | "digest">(kind: K, file: string, root: string, limit: number, tier: "global" | "project" | "session", location: string, diagnostics: MemoryDiagnostic[]) {
  const read = readBoundedRegular(file, limit, root, true);
  if (read.status === "absent") return null;
  if (read.status === "invalid") {
    diagnostics.push({ tier, location, code: read.code ?? "MEMORY_FILE_INVALID", message: "record quarantined; source left unchanged" });
    return null;
  }
  try {
    const record = decodeMemory(kind, read.bytes!);
    if (!secretFree(JSON.stringify(record))) {
      diagnostics.push({ tier, location, code: "MEMORY_SECRET", message: "sensitive record excluded from admission" });
      return null;
    }
    return record;
  } catch {
    diagnostics.push({ tier, location, code: "MEMORY_INVALID", message: "invalid memory_v1 record; source left unchanged" });
    return null;
  }
}

const DELETE_STATE_LIMIT = 512 * 1024;
const DELETE_STATE_MAX_ENTRIES = 256;

interface DeleteStateEntry {
  readonly id: string;
  readonly tier: MemoryTier;
  readonly revision: string;
  readonly archiveMatches: number;
  readonly stage: "prepared" | "complete";
  /** Canonical destination store identity that prepared this deletion intent. */
  readonly destination?: string;
  /** Private copy of the target fact retained while deletion is unresolved, so an interrupted deletion can settle. */
  readonly fact?: MemoryFact;
  /** Expected pre/post active and archive digests bound to this deletion intent. */
  readonly oldActiveDigest?: string;
  readonly newActiveDigest?: string;
  readonly oldArchiveDigest?: string;
  readonly newArchiveDigest?: string;
}

function deleteStatePath(paths: MemoryPaths, tier: MemoryTier): string {
  return tier === "global" ? paths.operatorDeleteState : paths.projectDeleteState;
}

function readDeleteState(file: string, root: string): DeleteStateEntry[] {
  const read = readBoundedRegular(file, DELETE_STATE_LIMIT, root);
  if (read.status === "absent") return [];
  if (read.status !== "ok") throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete state is not readable");
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.bytes!.toString("utf8"));
  } catch {
    throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete state is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete state is invalid");
  const record = parsed as { schemaVersion?: unknown; entries?: unknown };
  if (record.schemaVersion !== 1 || !Array.isArray(record.entries) || record.entries.length > DELETE_STATE_MAX_ENTRIES) {
    throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete state has an invalid shape");
  }
  const entries: DeleteStateEntry[] = [];
  for (const item of record.entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete entry is invalid");
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(entry.id)) throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete entry id is invalid");
    if (entry.tier !== "global" && entry.tier !== "project") throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete entry tier is invalid");
    if (typeof entry.revision !== "string" || !/^[a-f0-9]{16,64}$/.test(entry.revision)) throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete entry revision is invalid");
    if (typeof entry.archiveMatches !== "number" || !Number.isInteger(entry.archiveMatches) || entry.archiveMatches < 0) throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete entry archive count is invalid");
    if (entry.stage !== "prepared" && entry.stage !== "complete") throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete entry stage is invalid");
    let destination: string | undefined;
    if (entry.destination !== undefined) {
      if (typeof entry.destination !== "string" || !/^[a-f0-9]{64}$/.test(entry.destination)) {
        throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete entry destination is not a valid store digest");
      }
      destination = entry.destination;
    }
    let fact: MemoryFact | undefined;
    if (entry.fact !== undefined) {
      try {
        const candidate = entry.fact as MemoryFact;
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate) || candidate.id !== entry.id) throw new Error("invalid");
        encodeMemory(entry.tier === "global" ? "user" : "project", [candidate]);
        fact = candidate;
      } catch {
        throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete entry fact is invalid");
      }
    }
    const digests: { oldActiveDigest?: string; newActiveDigest?: string; oldArchiveDigest?: string; newArchiveDigest?: string } = {};
    let digestFields = 0;
    for (const key of ["oldActiveDigest", "newActiveDigest", "oldArchiveDigest", "newArchiveDigest"] as const) {
      const value = entry[key];
      if (value === undefined) continue;
      digestFields++;
      if (typeof value !== "string" || !/^(?:absent|[a-f0-9]{64})$/.test(value)) throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete entry digest is invalid");
      digests[key] = value;
    }
    if (digestFields > 0 && digestFields < 4) throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete entry digest set is incomplete; remove or repair the prepared delete_state.json entry before retrying");
    entries.push({ id: entry.id, tier: entry.tier, revision: entry.revision, archiveMatches: entry.archiveMatches, stage: entry.stage, ...(destination ? { destination } : {}), ...(fact ? { fact } : {}), ...digests });
  }
  return entries;
}

/** Keep every unresolved deletion until recovery; rotate only completed tombstones and refuse when full. */
function boundDeleteEntries(entries: readonly DeleteStateEntry[]): DeleteStateEntry[] {
  const unresolved = entries.filter((entry) => entry.stage === "prepared").length;
  if (unresolved > DELETE_STATE_MAX_ENTRIES) {
    throw new MemoryStoreError("MEMORY_DELETE_JOURNAL_FULL", "unresolved deletion journal entries fill the journal; recover pending deletions first");
  }
  let completesToDrop = entries.filter((entry) => entry.stage === "complete").length - (DELETE_STATE_MAX_ENTRIES - unresolved);
  if (completesToDrop <= 0) return [...entries];
  const kept: DeleteStateEntry[] = [];
  for (const entry of entries) {
    if (entry.stage === "complete" && completesToDrop > 0) {
      completesToDrop--;
      continue;
    }
    kept.push(entry);
  }
  return kept;
}

function writeDeleteState(file: string, root: string, entries: readonly DeleteStateEntry[]): void {
  const dir = path.dirname(file);
  ensureContainedDirectory(root, dir);
  if (!contained(root, file)) throw new MemoryStoreError("MEMORY_PATH_ESCAPE", "memory delete state escapes its authorized root");
  const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, entries }) + "\n", "utf8");
  if (bytes.length > DELETE_STATE_LIMIT) throw new MemoryStoreError("MEMORY_DELETE_STATE_INVALID", "memory delete state exceeds its bound");
  const temp = path.join(dir, `.delete_state.${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    writeFully(fd, bytes, "Could not write memory delete state");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
    try { fs.chmodSync(file, 0o600); } catch {}
    fsyncDirectoryDurably(dir);
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {}
    if (error instanceof MemoryStoreError) throw error;
    throw new MemoryStoreError("MEMORY_DELETE_STATE_FAILED", "memory delete state could not be published");
  }
}

/** Finish prepared deletions under the tier lock, including when the active record is already absent. */
function reconcilePreparedDeletes(paths: MemoryPaths, tier: MemoryTier, root: string): { recovered: Map<string, MemoryFact>; archivePurgedByFact: Map<string, number> } {
  const stateFile = deleteStatePath(paths, tier);
  if (!fs.existsSync(stateFile)) return { recovered: new Map(), archivePurgedByFact: new Map() };
  const entries = readDeleteState(stateFile, root);
  const prepared = entries.filter((entry) => entry.stage === "prepared" && entry.tier === tier);
  if (!prepared.length) return { recovered: new Map(), archivePurgedByFact: new Map() };
  if (tier === "project") requireProjectIgnorePolicy(paths.workspace, true);
  const kind: MemoryFactKind = tier === "global" ? "user" : "project";
  const target = tier === "global" ? paths.userFacts : paths.projectFacts;
  const limit = tier === "global" ? MEMORY_LIMITS.userBytes : MEMORY_LIMITS.projectBytes;
  const archive = tier === "global" ? paths.operatorArchive : paths.projectArchive;
  const diagnostics: MemoryDiagnostic[] = [];
  const loaded = decodeFacts(kind, target, root, limit, diagnostics, tier);
  if (loaded.blocked) throw new MemoryStoreError("MEMORY_STORE_INVALID", "existing memory records must be repaired before recovering deletions");
  const active = new Map(loaded.facts.map((fact) => [fact.id, fact]));
  const destination = storeDestinationIdentity(paths, tier);
  for (const entry of prepared) {
    if (entry.destination !== destination) {
      throw new MemoryStoreError("MEMORY_DELETE_CONFLICT", "prepared deletion belongs to a different memory store; refusing to recover over a copied journal");
    }
    if (entry.oldActiveDigest === undefined || entry.newActiveDigest === undefined
        || entry.oldArchiveDigest === undefined || entry.newArchiveDigest === undefined) {
      throw new MemoryStoreError("MEMORY_DELETE_CONFLICT", "prepared deletion lacks verified pre/post digests; remove or repair the prepared entry in delete_state.json (or recover it with an operator) before retrying");
    }
  }
  const recovered = new Map<string, MemoryFact>();
  const archivePurgedByFact = new Map<string, number>();
  let kept = [...loaded.facts];
  let activeDirty = false;
  let activeDigest = bytesDigest(readOptionalRegular(target, limit, root));
  let archiveDigest = bytesDigest(readOptionalRegular(archive, MEMORY_LIMITS.archiveBytes, root));
  for (const entry of prepared) {
    if (activeDigest !== entry.oldActiveDigest && activeDigest !== entry.newActiveDigest) {
      throw new MemoryStoreError("MEMORY_DELETE_CONFLICT", "active memory changed after deletion was prepared; refusing to recover over a conflicting revision");
    }
    if (archiveDigest !== entry.oldArchiveDigest && archiveDigest !== entry.newArchiveDigest) {
      throw new MemoryStoreError("MEMORY_DELETE_CONFLICT", "memory archive changed after deletion was prepared; refusing to recover over a conflicting revision");
    }
    // An observed post-image may have been renamed but not yet made durable by the interrupted operation: sync its
    // directory before settling the prepared entry as complete, so a later crash cannot revert the visible file.
    if (activeDigest === entry.newActiveDigest && entry.newActiveDigest !== entry.oldActiveDigest) {
      fsyncDirectoryDurably(path.dirname(target));
    }
    if (archiveDigest === entry.newArchiveDigest && entry.newArchiveDigest !== entry.oldArchiveDigest) {
      fsyncDirectoryDurably(path.dirname(archive));
    }
    if (activeDigest === entry.oldActiveDigest && entry.oldActiveDigest !== entry.newActiveDigest) {
      const next = kept.filter((fact) => fact.id !== entry.id);
      if (bytesDigest(encodeMemory(kind, next)) !== entry.newActiveDigest) {
        throw new MemoryStoreError("MEMORY_DELETE_CONFLICT", "active memory post-state does not match the prepared deletion intent");
      }
      kept = next;
      activeDirty = true;
      activeDigest = entry.newActiveDigest;
    }
    let purged = 0;
    if (archiveDigest === entry.oldArchiveDigest && entry.oldArchiveDigest !== entry.newArchiveDigest) {
      purged = purgeArchiveId(paths, root, archive, entry.id);
      const after = bytesDigest(readOptionalRegular(archive, MEMORY_LIMITS.archiveBytes, root));
      if (after !== entry.newArchiveDigest) throw new MemoryStoreError("MEMORY_DELETE_CONFLICT", "archive post-state does not match the prepared deletion intent");
      archiveDigest = after;
    }
    archivePurgedByFact.set(entry.id, purged);
    const fact = active.get(entry.id) ?? entry.fact;
    if (fact) recovered.set(entry.id, fact);
  }
  if (activeDirty) writeCanonical(paths, root, target, kind, kept);
  const updated = entries.map((entry) => entry.stage === "prepared" && entry.tier === tier
    ? { id: entry.id, tier: entry.tier, revision: entry.revision, archiveMatches: entry.archiveMatches, stage: "complete" as const }
    : entry);
  writeDeleteState(stateFile, root, boundDeleteEntries(updated));
  return { recovered, archivePurgedByFact };
}
interface DeletedIdsView {
  readonly ids: Set<string>;
  readonly valid: boolean;
}

/** Read-only tombstone view for admission; invalid metadata withholds the tier instead of re-admitting records. */
function deletedIds(file: string, root: string): DeletedIdsView {
  try {
    return { ids: new Set(readDeleteState(file, root).map((entry) => entry.id)), valid: true };
  } catch {
    return { ids: new Set(), valid: false };
  }
}

const SESSION_SCAN_LIMIT = 1024;
const SESSION_ENTRY_SCAN_LIMIT = SESSION_SCAN_LIMIT * 2;

/**
 * The same deterministic bounded digest scan is used for reads and pruning; overflow is reported, never silent.
 * `overflowAllowance` is used only under the save lock to recognize at most that many overflow entries left by an
 * interrupted publish-then-prune cycle so retention can finish on the next writable open.
 */
function sessionDigestScan(dir: string, overflowAllowance = 0): { names: string[]; truncated: boolean; entriesRead: number } {
  const names: string[] = [];
  const nameLimit = SESSION_SCAN_LIMIT + overflowAllowance;
  const entryLimit = SESSION_ENTRY_SCAN_LIMIT + overflowAllowance;
  let entriesRead = 0;
  let truncated = false;
  const handle = fs.opendirSync(dir);
  try {
    for (;;) {
      const entry = handle.readSync();
      if (!entry) break;
      entriesRead++;
      if (entry.name.endsWith(".json")) {
        if (names.length < nameLimit) names.push(entry.name);
        else { truncated = true; break; }
      }
      if (entriesRead >= entryLimit) { truncated = true; break; }
    }
  } finally {
    handle.closeSync();
  }
  names.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return { names, truncated, entriesRead };
}

export interface MemoryLoadInput {
  readonly workspace: string;
  readonly homeDir: string;
  readonly trusted?: boolean;
  readonly sessionId?: string;
  /** Prefix revalidation only reads fact stores; skip working state and session digest directory I/O. */
  readonly prefixOnly?: boolean;
}

export function loadMemoryState(input: MemoryLoadInput): MemoryLoadResult {
  const trusted = input.trusted === true;
  const home = path.resolve(input.homeDir);
  const operatorRoot = path.join(home, ".nexus", "memory");
  const userFacts = path.join(operatorRoot, "user_facts.jsonl");
  const operatorDeleteState = path.join(operatorRoot, "delete_state.json");
  const diagnostics: MemoryDiagnostic[] = [];
  const warnings: string[] = [];
  const user = decodeFacts("user", userFacts, home, MEMORY_LIMITS.userBytes, diagnostics, "global");
  const userDeleted = deletedIds(operatorDeleteState, home);
  if (!userDeleted.valid) {
    diagnostics.push({ tier: "global", location: "~/.nexus/memory/delete_state.json", code: "MEMORY_DELETE_STATE_INVALID", message: "operator deletion journal is unreadable or invalid; operator facts withheld until recovery" });
    user.facts = [];
    warnings.push("operator memory has an invalid deletion journal and is withheld until recovery");
  } else if (userDeleted.ids.size > 0) {
    user.facts = user.facts.filter((fact) => !userDeleted.ids.has(fact.id));
  }
  let project: { facts: MemoryFact[]; blocked: boolean } = { facts: [], blocked: false };
  let working: WorkingState | null = null;
  const digests: SessionDigest[] = [];
  if (trusted) {
    // Project paths (including canonical alias resolution) are resolved only after the trust check.
    const paths = memoryPaths(input.workspace, input.homeDir);
    project = decodeFacts("project", paths.projectFacts, paths.workspace, MEMORY_LIMITS.projectBytes, diagnostics, "project");
    const projectDeleted = deletedIds(paths.projectDeleteState, paths.workspace);
    if (!projectDeleted.valid) {
      diagnostics.push({ tier: "project", location: ".nexus/memory/delete_state.json", code: "MEMORY_DELETE_STATE_INVALID", message: "project deletion journal is unreadable or invalid; project facts withheld until recovery" });
      project.facts = [];
      warnings.push("project memory has an invalid deletion journal and is withheld until recovery");
    } else if (projectDeleted.ids.size > 0) {
      project.facts = project.facts.filter((fact) => !projectDeleted.ids.has(fact.id));
    }
    if (input.prefixOnly !== true) {
      working = decodeSingle("working", paths.working, paths.workspace, MEMORY_LIMITS.workingBytes, "session", ".nexus/memory/working_state.json", diagnostics);
      const sessionsState = inspectContainedDirectory(paths.workspace, paths.sessionsDir);
      if (sessionsState === "invalid" || sessionsState === "escape") {
        diagnostics.push({ tier: "session", location: ".nexus/memory/sessions", code: "MEMORY_PATH_ESCAPE", message: "session digest directory is outside the workspace or unsafe" });
      } else if (sessionsState === "ok") {
        try {
          const scan = sessionDigestScan(paths.sessionsDir);
          if (scan.truncated) {
            diagnostics.push({ tier: "session", location: ".nexus/memory/sessions", code: "MEMORY_SCAN_TRUNCATED", message: `session digest scan stopped at ${SESSION_SCAN_LIMIT} entries; newest records beyond the bound may be absent` });
          }
          const decoded: SessionDigest[] = [];
          for (const name of scan.names) {
            const digest = decodeSingle("digest", path.join(paths.sessionsDir, name), paths.workspace, MEMORY_LIMITS.digestBytes, "session", `.nexus/memory/sessions/${name}`, diagnostics);
            // Only canonical digest filenames are owned by retention/recall; unrelated backups keep their bytes.
            if (digest && digest.store_id === storeDestinationIdentity(paths, "project") && path.basename(name) === name && name === sessionDigestFileName(digest.session_id)) decoded.push(digest);
          }
          decoded.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.session_id.localeCompare(b.session_id));
          digests.push(...decoded.slice(0, MEMORY_LIMITS.sessionDigests));
        } catch {
          diagnostics.push({ tier: "session", location: ".nexus/memory/sessions", code: "MEMORY_UNREADABLE", message: "session digests unavailable" });
        }
      }
    }
    if (diagnostics.some((item) => item.tier === "project" || item.tier === "session") && project.facts.length === 0) {
      warnings.push("project memory has quarantined records; see diagnostics");
    }
  }
  return Object.freeze({
    userFacts: Object.freeze([...user.facts]),
    projectFacts: Object.freeze([...project.facts]),
    working: working ? Object.freeze({ ...working }) : null,
    digests: Object.freeze(digests.map((item) => Object.freeze({ ...item }))),
    diagnostics: Object.freeze(diagnostics.map((item) => Object.freeze({ ...item }))),
    warnings: Object.freeze(warnings),
    trusted,
    blocked: { user: user.blocked, project: project.blocked },
  });
}

function validGlob(glob: string): void {
  if (!glob || Buffer.byteLength(glob, "utf8") > MEMORY_LIMITS.scopePathBytes) throw new MemoryStoreError("MEMORY_SCOPE_INVALID", "scope path is empty or too long");
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\\]/.test(glob) || containsHiddenFormat(glob) || /^[A-Za-z]:/.test(glob) || glob.startsWith("/") || glob.startsWith("!")) {
    throw new MemoryStoreError("MEMORY_SCOPE_INVALID", "scope paths must be workspace-relative POSIX globs without hidden format characters");
  }
  if (/[[\]{}()]/.test(glob)) throw new MemoryStoreError("MEMORY_SCOPE_INVALID", "unsupported glob syntax");
  const parts = glob.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) throw new MemoryStoreError("MEMORY_SCOPE_INVALID", "scope path components must be literal");
  if (parts.some((part) => part.includes("**") && part !== "**")) throw new MemoryStoreError("MEMORY_SCOPE_INVALID", "** must be a whole path component");
}

export function normalizeScopePaths(input: readonly string[] | undefined): string[] {
  if (!input) return [];
  if (!Array.isArray(input) || input.length > MEMORY_LIMITS.scopePaths) throw new MemoryStoreError("MEMORY_SCOPE_INVALID", "too many scope paths");
  for (const item of input) {
    if (typeof item !== "string") throw new MemoryStoreError("MEMORY_SCOPE_INVALID", "scope paths must be strings");
    validGlob(item);
  }
  const unique = [...new Set(input)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  if (unique.length > MEMORY_LIMITS.scopePaths) throw new MemoryStoreError("MEMORY_SCOPE_INVALID", "too many scope paths");
  return unique;
}

const CATEGORIES: readonly MemoryCategory[] = ["architecture", "build_env", "user_correction", "invariant", "pitfall"];
const SOURCES: readonly MemorySource[] = ["user_explicit", "verified_fix", "subagent_distilled"];

export function normalizeMemoryStatement(input: unknown, category?: MemoryCategory): string {
  if (typeof input !== "string") throw new MemoryStoreError("MEMORY_STATEMENT_INVALID", "statement must be a string");
  const scalarsBefore = [...input].length;
  if (scalarsBefore > MEMORY_LIMITS.statementScalars) throw new MemoryStoreError("MEMORY_STATEMENT_OVERSIZE", "statement exceeds 400 characters");
  const raw = input.normalize("NFKC");
  // Inspect original line structure before whitespace collapse so JS/Rust frame lines remain anchored.
  if (/Traceback \(most recent call last\):/i.test(raw) || /(?:^|\r?\n)\s+at .+\(.+:\d+:\d+\)/.test(raw) || /(?:^|\r?\n)\s*#\d+\s+\S/.test(raw)) {
    throw new MemoryStoreError("MEMORY_STATEMENT_INVALID", "raw stack traces cannot be stored as memory");
  }
  const normalized = raw.replace(/\s+/gu, " ").trim();
  const scalars = [...normalized].length;
  if (scalars < 1 || scalars > MEMORY_LIMITS.statementScalars) throw new MemoryStoreError("MEMORY_STATEMENT_INVALID", "statement must contain 1-400 characters");
  if (/[\p{Cc}\p{Cs}]/u.test(normalized)) throw new MemoryStoreError("MEMORY_STATEMENT_INVALID", "statement contains control characters");
  if (containsHiddenFormat(normalized)) throw new MemoryStoreError("MEMORY_STATEMENT_INVALID", "statement contains hidden formatting characters");
  if (/Traceback \(most recent call last\):/i.test(normalized) || /(?:^|\n)\s+at .+\(.+:\d+:\d+\)/m.test(normalized) || /(?:^|\n)\s*#\d+\s+\S/.test(normalized)) {
    throw new MemoryStoreError("MEMORY_STATEMENT_INVALID", "raw stack traces cannot be stored as memory");
  }
  try {
    const parsed: unknown = JSON.parse(normalized);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && ["tool", "output", "stdout", "stderr", "result"].some((key) => key in (parsed as Record<string, unknown>))) {
      throw new MemoryStoreError("MEMORY_STATEMENT_INVALID", "raw tool dumps cannot be stored as memory");
    }
  } catch (error) {
    if (error instanceof MemoryStoreError) throw error;
  }
  if (!secretFree(normalized)) throw new MemoryStoreError("MEMORY_SECRET", "sensitive content cannot be stored as memory");
  if (category === "architecture" || category === "build_env") {
    const concrete = /(?:^|\s)(?:[\w.-]+\/)+[\w.-]+|[\w-]+::[\w-]+|\b[A-Za-z_]\w*\.[A-Za-z_]\w*\b|\b(?:npm|pnpm|yarn|bun|cargo|pytest|go|make|meson|ninja|python3?|node|git|docker|bwrap)\s+\S+/i;
    if (!concrete.test(normalized)) throw new MemoryStoreError("MEMORY_STATEMENT_INVALID", `${category} memory requires a concrete repository path, qualified symbol, or command with arguments`);
  }
  return normalized;
}

function tokensForStatement(statement: string): string[] {
  return statement.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function shingleSet(statement: string): Set<string> {
  const tokens = tokensForStatement(statement);
  if (tokens.length < 3) return new Set(tokens);
  const out = new Set<string>();
  for (let i = 0; i + 2 < tokens.length; i++) out.add(`${tokens[i]} ${tokens[i + 1]} ${tokens[i + 2]}`);
  return out;
}

function similarity(a: string, b: string): number {
  const left = shingleSet(a);
  const right = shingleSet(b);
  if (left.size === 0 && right.size === 0) return a === b ? 1 : 0;
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection++;
  return intersection / (left.size + right.size - intersection);
}

function criticalTokens(statement: string): string[] {
  const text = statement.normalize("NFKC");
  const found: Array<{ index: number; end: number; token: string }> = [];
  // Ordered, multiplicity-preserving protected tokens: signed literals, paired comparisons (left operator right),
  // paths/root names (punctuation intact), dotted/function/type symbols, unary negation and full command tails.
  for (const match of text.matchAll(
    /["'`][^"'`]+["'`]|(\S+\s*(?:<=|>=|==|!=|<|>)\s*\S+)|[+-]?(?:\d+(?:\.\d+)?|\.\d+)|[\w.-]*\/[\w./-]*|[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+|\b(?:Makefile|Dockerfile|Procfile|Gemfile|Rakefile|Vagrantfile|Justfile|Brewfile|Podfile|Fastfile|LICENSE|README|CHANGELOG)\b|!\s*\([^)]*\)|!\s*[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*(?:\(\))?|!|[\w-]+\(\)?|[\w-]+::[\w-]+|(?:^|\s)(?:npm|pnpm|yarn|bun|cargo|pytest|meson|ninja|python3?|node|git|docker|bwrap|make)\s+\S+(?:\s+\S+)*/gu,
  )) {
    const raw = match[0];
    const index = match.index ?? 0;
    const token = match[1] !== undefined
      ? match[1].replace(/\s+/g, "")
      : raw.startsWith("!") ? raw.trim().replace(/^!\s*/, "!") : raw.trim();
    found.push({ index, end: index + raw.length, token });
  }
  for (const match of text.matchAll(/\b(?:not|never|no|without|avoid|must|only)\b/giu)) {
    const index = match.index ?? 0;
    const end = index + match[0].length;
    if (found.some((item) => index < item.end && end > item.index)) continue;
    found.push({ index, end, token: `neg:${match[0].toLowerCase()}` });
  }
  // Expression-bearing rules compare the complete normalized condition so nested grouping, negation scope and
  // boolean connectives cannot collapse into an equivalent token subset.
  if (/&&|\|\||!|<=|>=|==|!=|[<>]/.test(text)) {
    found.push({ index: text.length, end: text.length, token: `expr:${text.replace(/\s+/g, " ").trim()}` });
  }
  return found.sort((a, b) => a.index - b.index || a.end - b.end).map((item) => item.token);
}

function sameCritical(a: string, b: string): boolean {
  const left = criticalTokens(a);
  const right = criticalTokens(b);
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function sameScope(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function factLineBytes(fact: MemoryFact): number {
  return Buffer.byteLength(JSON.stringify(fact), "utf8") + 1;
}

function encodedFactsBytes(facts: readonly MemoryFact[]): number {
  return facts.reduce((total, fact) => total + factLineBytes(fact), 0);
}

function nowIso(now: Date): string {
  return now.toISOString();
}

function makeId(existing: ReadonlySet<string>): string {
  for (let i = 0; i < 16; i++) {
    const id = randomBytes(16).toString("hex");
    if (!existing.has(id)) return id;
  }
  throw new MemoryStoreError("MEMORY_ID_EXHAUSTED", "could not allocate a unique fact ID");
}

function scoreOf(fact: MemoryFact, nowMs: number): number {
  const last = Date.parse(fact.last_used_at);
  const days = Number.isFinite(last) ? Math.max(0, nowMs - last) / 86_400_000 : 0;
  const raw = fact.confidence * 2 + Math.log(1 + fact.use_count) - 0.05 * days;
  return Math.round(raw * 1e6) / 1e6;
}

function lockPath(paths: MemoryPaths, tier: MemoryTier): string {
  if (tier === "global") {
    ensureContainedDirectory(paths.home, paths.locksDir);
    return path.join(paths.locksDir, "global.lock");
  }
  // Project writers serialize per canonical worktree, shared across operator homes and symlink aliases.
  const root = realRoot(paths.workspace);
  const locks = path.join(root, ".nexus", "memory", "locks");
  ensureContainedDirectory(root, locks);
  return path.join(locks, "project.lock");
}

function openMemoryLock(lock: string, root: string): number {
  if (!contained(root, lock)) throw new MemoryStoreError("MEMORY_PATH_ESCAPE", "memory lock escapes its authorized root");
  const safe = (stat: fs.Stats): boolean => stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && privateMetadataSafe(stat);
  let before: fs.Stats | undefined;
  try {
    before = fs.lstatSync(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new MemoryStoreError("MEMORY_LOCK_INVALID", "memory lock is not accessible");
    }
  }
  if (before && !safe(before)) {
    throw new MemoryStoreError("MEMORY_LOCK_INVALID", "memory lock must be a private regular single-link file");
  }
  let fd: number;
  try {
    fd = fs.openSync(lock, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  } catch {
    throw new MemoryStoreError("MEMORY_LOCK_INVALID", "memory lock could not be opened without following links");
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!safe(opened)) throw new MemoryStoreError("MEMORY_LOCK_INVALID", "opened memory lock is not a private regular single-link file");
    let after: fs.Stats;
    try {
      after = fs.lstatSync(lock);
    } catch {
      throw new MemoryStoreError("MEMORY_LOCK_INVALID", "memory lock changed while it was being opened");
    }
    if (!safe(after) || after.dev !== opened.dev || after.ino !== opened.ino ||
        (before && (before.dev !== opened.dev || before.ino !== opened.ino))) {
      throw new MemoryStoreError("MEMORY_LOCK_INVALID", "memory lock changed while it was being opened");
    }
    return fd;
  } catch (error) {
    try { fs.closeSync(fd); } catch {}
    throw error;
  }
}

function withMemoryLock<T>(paths: MemoryPaths, tier: MemoryTier, fn: () => T): T {
  if (tier === "project") requireProjectIgnorePolicy(paths.workspace, true);
  const lock = lockPath(paths, tier);
  const fd = openMemoryLock(lock, tier === "global" ? paths.home : realRoot(paths.workspace));
  try {
    try {
      flockSync(fd, "exnb");
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
      if (code === "EAGAIN" || code === "EWOULDBLOCK" || code === "EBUSY") {
        throw new MemoryStoreError("MEMORY_BUSY", "another memory writer holds the store lock");
      }
      throw error;
    }
    return fn();
  } finally {
    fs.closeSync(fd);
  }
}

function writeCanonical<T extends MemoryKind>(paths: MemoryPaths, root: string, target: string, kind: T, value: Parameters<typeof encodeMemory<T>>[1]): Buffer {
  const bytes = encodeMemory(kind, value);
  const dir = path.dirname(target);
  ensureContainedDirectory(root, dir);
  if (!contained(root, target)) throw new MemoryStoreError("MEMORY_PATH_ESCAPE", "memory target escapes its authorized root");
  const temp = path.join(dir, `.${path.basename(target)}.${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    writeFully(fd, bytes, "Could not write complete memory record");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, target);
    try { fs.chmodSync(target, 0o600); } catch {}
    fsyncDirectoryDurably(dir);
    return bytes;
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {}
    if (error instanceof MemoryStoreError) throw error;
    throw new MemoryStoreError("MEMORY_WRITE_FAILED", "memory record could not be written");
  }
}

function archiveContentBytes(root: string, archive: string, facts: readonly MemoryFact[]): Buffer | null {
  const existing = readBoundedRegular(archive, MEMORY_LIMITS.archiveBytes, root);
  if (existing.status === "invalid") throw new MemoryStoreError("MEMORY_ARCHIVE_INVALID", "memory archive is not readable");
  if (!facts.length) return existing.status === "ok" ? existing.bytes! : null;
  const newFacts = facts.map((fact) => redactForPersistence(fact));
  const newIds = new Set(newFacts.map((fact) => fact.id));
  const oldBytes = existing.status === "ok" ? existing.bytes! : Buffer.alloc(0);
  const oldLines: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < oldBytes.length; i++) {
    if (oldBytes[i] === 0x0a) {
      oldLines.push(oldBytes.subarray(start, i + 1));
      start = i + 1;
    }
  }
  if (start < oldBytes.length) oldLines.push(oldBytes.subarray(start));
  const records = oldLines.filter((lineBytes) => {
    const line = lineBytes[lineBytes.length - 1] === 0x0a ? lineBytes.subarray(0, -1).toString("utf8") : lineBytes.toString("utf8");
    try {
      const parsed = JSON.parse(line) as { id?: unknown };
      if (typeof parsed.id === "string" && newIds.has(parsed.id)) return false;
    } catch {}
    return true;
  });
  const appended = Buffer.from(`${newFacts.map((fact) => JSON.stringify(fact)).join("\n")}\n`, "utf8");
  const assemble = (): Buffer => {
    const prefix = Buffer.concat(records);
    const separator = prefix.length > 0 && prefix[prefix.length - 1] !== 0x0a ? Buffer.from("\n") : Buffer.alloc(0);
    return Buffer.concat([prefix, separator, appended]);
  };
  let output = assemble();
  while (records.length > 0 && output.length > MEMORY_LIMITS.archiveBytes) {
    records.shift();
    output = assemble();
  }
  if (output.length > MEMORY_LIMITS.archiveBytes) throw new MemoryStoreError("MEMORY_ARCHIVE_FULL", "memory archive cannot fit the new records within its size limit");
  return output;
}

function bytesDigest(bytes: Buffer | null): string {
  return bytes === null ? "absent" : createHash("sha256").update(bytes).digest("hex");
}

function readOptionalRegular(file: string, limit: number, root: string): Buffer | null {
  const read = readBoundedRegular(file, limit, root);
  if (read.status === "absent") return null;
  if (read.status !== "ok") throw new MemoryStoreError("MEMORY_WRITE_FAILED", "memory file is not readable for transactional publication");
  return read.bytes!;
}

function writeBytesAtomic(root: string, target: string, bytes: Buffer, failureCode: string): void {
  const dir = path.dirname(target);
  ensureContainedDirectory(root, dir);
  if (!contained(root, target)) throw new MemoryStoreError("MEMORY_PATH_ESCAPE", "memory target escapes its authorized root");
  const temp = path.join(dir, `.txn.${path.basename(target)}.${randomUUID()}.tmp`);
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    writeFully(fd, bytes, "Could not write complete memory record");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, target);
    renamed = true;
    try { fs.chmodSync(target, 0o600); } catch {}
    fsyncDirectoryDurably(dir);
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    if (!renamed) { try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {} }
    if (error instanceof MemoryStoreError) throw error;
    throw new MemoryStoreError(failureCode, "memory file could not be published");
  }
}

interface MemoryAddTransaction {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly tier: MemoryTier;
  readonly destination: string;
  readonly oldActiveDigest: string;
  readonly newActiveDigest: string;
  readonly oldArchiveDigest: string;
  readonly newArchiveDigest: string;
  readonly newActiveBase64: string;
  readonly newArchiveBase64: string | null;
}
const TRANSACTION_LIMIT = MEMORY_LIMITS.archiveBytes * 2 + MEMORY_LIMITS.projectBytes * 2 + 4096;

function transactionPath(paths: MemoryPaths, tier: MemoryTier): string {
  return tier === "global" ? paths.operatorTransaction : paths.projectTransaction;
}

function readTransaction(file: string, root: string): MemoryAddTransaction | null {
  const read = readBoundedRegular(file, TRANSACTION_LIMIT, root);
  if (read.status === "absent") return null;
  if (read.status !== "ok") throw new MemoryStoreError("MEMORY_TRANSACTION_CONFLICT", "memory transaction journal is not readable");
  let parsed: unknown;
  try { parsed = JSON.parse(read.bytes!.toString("utf8")); } catch { throw new MemoryStoreError("MEMORY_TRANSACTION_CONFLICT", "memory transaction journal is invalid"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new MemoryStoreError("MEMORY_TRANSACTION_CONFLICT", "memory transaction journal is invalid");
  const item = parsed as Record<string, unknown>;
  const textKeys = ["id", "tier", "destination", "oldActiveDigest", "newActiveDigest", "oldArchiveDigest", "newArchiveDigest", "newActiveBase64"] as const;
  for (const key of textKeys) if (typeof item[key] !== "string") throw new MemoryStoreError("MEMORY_TRANSACTION_CONFLICT", "memory transaction journal is invalid");
  if (item.newArchiveBase64 !== null && typeof item.newArchiveBase64 !== "string") throw new MemoryStoreError("MEMORY_TRANSACTION_CONFLICT", "memory transaction journal is invalid");
  if (item.schemaVersion !== 1 || (item.tier !== "global" && item.tier !== "project")) throw new MemoryStoreError("MEMORY_TRANSACTION_CONFLICT", "memory transaction journal is invalid");
  if (typeof item.destination !== "string" || !/^[a-f0-9]{64}$/.test(item.destination)) {
    throw new MemoryStoreError("MEMORY_TRANSACTION_CONFLICT", "memory transaction journal destination is not a valid store digest");
  }
  return item as unknown as MemoryAddTransaction;
}

function writeTransaction(file: string, root: string, journal: MemoryAddTransaction): void {
  writeBytesAtomic(root, file, Buffer.from(JSON.stringify(journal) + "\n", "utf8"), "MEMORY_TRANSACTION_FAILED");
}

function clearTransaction(file: string, root: string): void {
  try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch {}
  try { fsyncDirectoryDurably(path.dirname(file)); } catch {}
  void root;
}

/** Finish or reject a pending active+archive publication from an interrupted add under the owner lock. */
function reconcileAddTransaction(paths: MemoryPaths, tier: MemoryTier, root: string): void {
  const journalPath = transactionPath(paths, tier);
  const journal = readTransaction(journalPath, root);
  if (!journal) return;
  if (journal.tier !== tier) throw new MemoryStoreError("MEMORY_TRANSACTION_CONFLICT", "memory transaction tier mismatch");
  // Refuse a copied journal before any replay, directory sync or cleanup: its post-image belongs to another store.
  if (journal.destination !== storeDestinationIdentity(paths, tier)) {
    throw new MemoryStoreError("MEMORY_TRANSACTION_CONFLICT", "add transaction belongs to a different memory store; refusing recovery over a copied journal");
  }
  const activePath = tier === "global" ? paths.userFacts : paths.projectFacts;
  const archivePath = tier === "global" ? paths.operatorArchive : paths.projectArchive;
  const activeLimit = tier === "global" ? MEMORY_LIMITS.userBytes : MEMORY_LIMITS.projectBytes;
  const active = readOptionalRegular(activePath, activeLimit, root);
  const archive = readOptionalRegular(archivePath, MEMORY_LIMITS.archiveBytes, root);
  const activeDigest = bytesDigest(active);
  const archiveDigest = bytesDigest(archive);
  if (activeDigest === journal.newActiveDigest && archiveDigest === journal.newArchiveDigest) {
    // The renames are visible but their directories may not have been synced before the interruption.
    fsyncDirectoryDurably(path.dirname(activePath));
    fsyncDirectoryDurably(path.dirname(archivePath));
    clearTransaction(journalPath, root);
    return;
  }
  if ((activeDigest !== journal.oldActiveDigest && activeDigest !== journal.newActiveDigest) ||
      (archiveDigest !== journal.oldArchiveDigest && archiveDigest !== journal.newArchiveDigest)) {
    throw new MemoryStoreError("MEMORY_TRANSACTION_CONFLICT", "memory transaction found conflicting bytes; refusing to overwrite");
  }
  if (activeDigest === journal.oldActiveDigest && archiveDigest === journal.newArchiveDigest && journal.oldArchiveDigest !== journal.newArchiveDigest) {
    throw new MemoryStoreError("MEMORY_TRANSACTION_CONFLICT", "memory transaction found conflicting publication ordering");
  }
  const newActive = Buffer.from(journal.newActiveBase64, "base64");
  const newArchive = journal.newArchiveBase64 === null ? null : Buffer.from(journal.newArchiveBase64, "base64");
  if (bytesDigest(newActive) !== journal.newActiveDigest || bytesDigest(newArchive) !== journal.newArchiveDigest) {
    throw new MemoryStoreError("MEMORY_TRANSACTION_CONFLICT", "memory transaction journal content does not match its digest");
  }
  // A visible post-image from the interrupted publication must be durable before completion is recorded.
  if (activeDigest === journal.newActiveDigest) fsyncDirectoryDurably(path.dirname(activePath));
  if (archiveDigest === journal.newArchiveDigest) fsyncDirectoryDurably(path.dirname(archivePath));
  if (activeDigest === journal.oldActiveDigest) writeBytesAtomic(root, activePath, newActive, "MEMORY_WRITE_FAILED");
  if (archiveDigest !== journal.newArchiveDigest) {
    if (newArchive === null) {
      try { fs.unlinkSync(archivePath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new MemoryStoreError("MEMORY_ARCHIVE_FAILED", "memory archive could not be removed during recovery"); }
      fsyncDirectoryDurably(path.dirname(archivePath));
    } else writeBytesAtomic(root, archivePath, newArchive, "MEMORY_ARCHIVE_FAILED");
  }
  clearTransaction(journalPath, root);
}

function publishAddTransaction(paths: MemoryPaths, tier: MemoryTier, root: string, activePath: string, newActive: Buffer, archivePath: string, newArchive: Buffer | null): void {
  const activeLimit = tier === "global" ? MEMORY_LIMITS.userBytes : MEMORY_LIMITS.projectBytes;
  const oldActive = readOptionalRegular(activePath, activeLimit, root);
  const oldArchive = readOptionalRegular(archivePath, MEMORY_LIMITS.archiveBytes, root);
  const journalPath = transactionPath(paths, tier);
  const journal: MemoryAddTransaction = {
    schemaVersion: 1, id: randomUUID(), tier, destination: storeDestinationIdentity(paths, tier),
    oldActiveDigest: bytesDigest(oldActive), newActiveDigest: bytesDigest(newActive),
    oldArchiveDigest: bytesDigest(oldArchive), newArchiveDigest: bytesDigest(newArchive),
    newActiveBase64: newActive.toString("base64"), newArchiveBase64: newArchive?.toString("base64") ?? null,
  };
  // Prepare both complete temp files before journaling/publishing so an unwritable target cannot change either file.
  const activeDir = path.dirname(activePath);
  const archiveDir = path.dirname(archivePath);
  ensureContainedDirectory(root, activeDir);
  ensureContainedDirectory(root, archiveDir);
  if (!contained(root, activePath) || !contained(root, archivePath)) throw new MemoryStoreError("MEMORY_PATH_ESCAPE", "memory transaction target escapes its authorized root");
  const activeTemp = path.join(activeDir, `.${path.basename(activePath)}.${randomUUID()}.tmp`);
  const archiveTemp = newArchive === null ? undefined : path.join(archiveDir, `.${path.basename(archivePath)}.${randomUUID()}.tmp`);
  const prepare = (temp: string, bytes: Buffer): void => {
    let fd: number | undefined;
    try {
      fd = fs.openSync(temp, "wx", 0o600);
      writeFully(fd, bytes, "Could not prepare memory transaction file");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
    } catch {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {}
      throw new MemoryStoreError("MEMORY_WRITE_FAILED", "memory transaction file could not be prepared");
    }
  };
  const cleanupTemps = (): void => {
    for (const temp of [activeTemp, archiveTemp]) { if (temp) try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {} }
  };
  prepare(activeTemp, newActive);
  if (archiveTemp && newArchive) {
    try { prepare(archiveTemp, newArchive); } catch (error) { cleanupTemps(); throw error; }
  }
  try {
    writeTransaction(journalPath, root, journal);
  } catch (error) {
    cleanupTemps();
    throw error;
  }
  let activePublished = false;
  let archivePublished = false;
  try {
    // Publish active first; if the archive rename fails, roll the active file back to its old bytes.
    fs.renameSync(activeTemp, activePath);
    activePublished = true;
    try { fs.chmodSync(activePath, 0o600); } catch {}
    fsyncDirectoryDurably(activeDir);
    if (newArchive === null) {
      try { fs.unlinkSync(archivePath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    } else if (archiveTemp) fs.renameSync(archiveTemp, archivePath);
    archivePublished = true;
    try { fs.chmodSync(archivePath, 0o600); } catch {}
    fsyncDirectoryDurably(archiveDir);
    clearTransaction(journalPath, root);
  } catch (error) {
    if (!activePublished || archivePublished) {
      cleanupTemps();
      if (!activePublished) clearTransaction(journalPath, root);
      throw error instanceof MemoryStoreError ? error : new MemoryStoreError("MEMORY_WRITE_FAILED", "memory transaction could not be published");
    }
    try {
      cleanupTemps();
      if (oldActive === null) {
        if (fs.existsSync(activePath)) fs.unlinkSync(activePath);
        fsyncDirectoryDurably(activeDir);
      } else {
        writeBytesAtomic(root, activePath, oldActive, "MEMORY_WRITE_FAILED");
      }
      clearTransaction(journalPath, root);
      throw new MemoryStoreError("MEMORY_ARCHIVE_FAILED", "memory archive could not be published; active replacement was rolled back");
    } catch (rollbackError) {
      if (rollbackError instanceof MemoryStoreError && rollbackError.code === "MEMORY_ARCHIVE_FAILED") throw rollbackError;
      throw new MemoryStoreError("MEMORY_TRANSACTION_INCOMPLETE", "memory transaction failed and rollback could not be completed; recovery journal retained");
    }
  }
}

/** Publish a single active-fact update through the same recoverable journal as archive-changing adds. */
function publishFactStore(paths: MemoryPaths, tier: MemoryTier, root: string, kind: MemoryFactKind, activePath: string, facts: readonly MemoryFact[]): void {
  const archivePath = tier === "global" ? paths.operatorArchive : paths.projectArchive;
  const oldArchive = readOptionalRegular(archivePath, MEMORY_LIMITS.archiveBytes, root);
  publishAddTransaction(paths, tier, root, activePath, encodeMemory(kind, [...facts]), archivePath, oldArchive);
}

type GitProbe = "inside" | "outside" | "indeterminate";

function gitWorktreeProbe(workspace: string): GitProbe {
  try {
    const result = hardenedGit(workspace, ["rev-parse", "--is-inside-work-tree"], { allowFailure: true, timeoutMs: 2000 });
    if (result.timedOut) return "indeterminate";
    if (result.status === 0) return result.stdout.trim() === "true" ? "inside" : "indeterminate";
    if (result.status === 128 && /not a git repository/i.test(result.stderr)) return "outside";
    return "indeterminate";
  } catch {
    return "indeterminate";
  }
}

/** Require the DM1 verified ignore policy before publishing project facts in a Git workspace. */
function requireProjectIgnorePolicy(workspace: string, trusted: boolean): string | undefined {
  if (!trusted) return undefined;
  const probe = gitWorktreeProbe(workspace);
  if (probe === "indeterminate") {
    throw new MemoryStoreError("MEMORY_IGNORE_UNSAFE", "Git worktree probe failed; no project fact was published");
  }
  if (probe === "outside") {
    return "MEMORY_IGNORE_UNSAFE: non-Git workspace; facts stay in the private memory directory";
  }
  const result = initializeMemoryIgnore(workspace, "writable");
  if (result.status === "ready") return undefined;
  throw new MemoryStoreError("MEMORY_IGNORE_UNSAFE", "project memory ignore policy could not be verified; no project fact was published");
}

export interface AddMemoryFactInput {
  readonly workspace: string;
  readonly homeDir: string;
  readonly tier: MemoryTier;
  readonly trusted?: boolean;
  readonly category: MemoryCategory;
  readonly statement: string;
  readonly scopePaths?: readonly string[];
  readonly supersedes?: string;
  readonly pinned?: boolean;
  readonly source?: MemorySource;
  readonly confidence?: number;
  readonly now?: Date;
  readonly dryRun?: boolean;
  /** Fresh preview digest; rechecked under the owner lock before publishing. */
  readonly expectedRevision?: string;
}

export interface AddMemoryFactResult {
  readonly status: "added" | "duplicate";
  readonly fact: MemoryFact;
  readonly superseded: MemoryFact | null;
  readonly evicted: readonly MemoryFact[];
  readonly warnings: readonly string[];
  readonly revision: string;
}

function validateCategory(category: unknown): MemoryCategory {
  if (typeof category !== "string" || !CATEGORIES.includes(category as MemoryCategory)) {
    throw new MemoryStoreError("MEMORY_CATEGORY_INVALID", `category must be one of ${CATEGORIES.join(", ")}`);
  }
  return category as MemoryCategory;
}

function validateSource(source: unknown, tier: MemoryTier): MemorySource {
  if (source === undefined) return "user_explicit";
  if (typeof source !== "string" || !SOURCES.includes(source as MemorySource)) throw new MemoryStoreError("MEMORY_SOURCE_INVALID", "unknown memory source");
  if (tier === "global" && source !== "user_explicit") throw new MemoryStoreError("MEMORY_SOURCE_INVALID", "operator facts require user_explicit source");
  return source as MemorySource;
}

function defaultConfidence(source: MemorySource): number {
  return source === "user_explicit" ? 1 : source === "verified_fix" ? 0.9 : 0.75;
}

function validateConfidence(value: unknown, fallback: number): number {
  const confidence = value === undefined ? fallback : value;
  if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new MemoryStoreError("MEMORY_CONFIDENCE_INVALID", "confidence must be finite in [0, 1]");
  }
  return confidence;
}

function checkPinCap(facts: readonly MemoryFact[], tier: MemoryTier): void {
  const pinned = facts.filter((fact) => fact.pinned);
  const cap = tier === "global" ? MEMORY_LIMITS.globalPinBytes : MEMORY_LIMITS.projectPinBytes;
  if (encodedFactsBytes(pinned) > cap) throw new MemoryStoreError("MEMORY_PIN_FULL", `pinned ${tier} facts exceed ${cap} bytes`);
}

function isDuplicateStatement(a: string, b: string): boolean {
  if (a.normalize("NFKC") === b.normalize("NFKC")) return true;
  return similarity(a, b) >= 0.80 && sameCritical(a, b);
}

function findDuplicate(facts: readonly MemoryFact[], category: MemoryCategory, scopes: readonly string[], statement: string): MemoryFact | undefined {
  const normalized = statement.normalize("NFKC");
  const candidates = facts.filter((fact) => fact.category === category && sameScope(fact.scope_paths, scopes));
  for (const fact of candidates) {
    if (fact.statement.normalize("NFKC") === normalized) return fact;
  }
  let best: { fact: MemoryFact; score: number } | undefined;
  for (const fact of candidates) {
    const score = similarity(statement, fact.statement);
    if (score >= 0.80) {
      if (!sameCritical(statement, fact.statement)) throw new MemoryStoreError("MEMORY_CONFLICT", "a similar fact changes a literal, command, symbol or negation; review is required");
      if (!best || score > best.score || (score === best.score && fact.id < best.fact.id)) best = { fact, score };
    }
  }
  return best?.fact;
}

function evictProjectFacts(proposed: MemoryFact[], newId: string, nowMs: number): { kept: MemoryFact[]; evicted: MemoryFact[] } {
  let kept = [...proposed];
  if (encodedFactsBytes(kept) <= MEMORY_LIMITS.projectBytes) return { kept, evicted: [] };
  const evicted: MemoryFact[] = [];
  while (encodedFactsBytes(kept) > MEMORY_LIMITS.projectEvictTargetBytes) {
    const unpinned = kept.filter((fact) => !fact.pinned)
      .sort((a, b) => scoreOf(a, nowMs) - scoreOf(b, nowMs) || a.last_used_at.localeCompare(b.last_used_at) || a.id.localeCompare(b.id));
    if (!unpinned.length) throw new MemoryStoreError("MEMORY_FULL", "project memory is full and every fact is pinned");
    const victim = unpinned[0]!;
    if (victim.id === newId) throw new MemoryStoreError("MEMORY_FULL", "the new fact would be evicted; run /memory prune first");
    kept = kept.filter((fact) => fact.id !== victim.id);
    evicted.push(victim);
  }
  return { kept, evicted };
}

export function addMemoryFact(input: AddMemoryFactInput): AddMemoryFactResult {
  const tier = input.tier === "global" ? "global" : "project";
  if (tier === "project" && input.trusted !== true) throw new MemoryStoreError("MEMORY_UNTRUSTED", "project memory requires a trusted workspace");
  if (tier === "project" && !path.isAbsolute(input.workspace)) throw new MemoryStoreError("MEMORY_PATH_INVALID", "workspace must be absolute");
  const paths = memoryPaths(input.workspace, input.homeDir, { resolveProject: tier === "project" });
  const category = validateCategory(input.category);
  const source = validateSource(input.source, tier);
  const confidence = validateConfidence(input.confidence, defaultConfidence(source));
  const statement = normalizeMemoryStatement(input.statement, category);
  const scopes = normalizeScopePaths(input.scopePaths);
  const now = input.now ?? new Date();
  const nowText = nowIso(now);
  const kind: MemoryFactKind = tier === "global" ? "user" : "project";
  const target = tier === "global" ? paths.userFacts : paths.projectFacts;
  const root = tier === "global" ? paths.home : paths.workspace;
  const limit = tier === "global" ? MEMORY_LIMITS.userBytes : MEMORY_LIMITS.projectBytes;
  const warnings: string[] = [];

  const compute = (): AddMemoryFactResult => {
    if (input.dryRun !== true) {
      if (fs.existsSync(transactionPath(paths, tier))) {
        if (tier === "project") requireProjectIgnorePolicy(paths.workspace, true);
        reconcileAddTransaction(paths, tier, root);
      }
      reconcilePreparedDeletes(paths, tier, root);
    }
    const diagnostics: MemoryDiagnostic[] = [];
    const loaded = decodeFacts(kind, target, root, limit, diagnostics, tier);
    if (loaded.blocked) throw new MemoryStoreError("MEMORY_STORE_INVALID", "existing memory records must be repaired before writing");
    const revisionFor = (supersededId: string | null, evictedIds: readonly string[], duplicateId: string | null = null): string =>
      createHash("sha256").update(JSON.stringify({
        schemaVersion: 1, tier, destination: storeDestinationIdentity(paths, tier), facts: loaded.facts, category, statement,
        scopePaths: scopes, supersedes: input.supersedes ?? null, pinned: input.pinned ?? null,
        plannedSuperseded: supersededId, plannedEvicted: evictedIds, duplicateId,
      })).digest("hex");
    const checkRevision = (revision: string): void => {
      if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
        throw new MemoryStoreError("MEMORY_REVISION_CONFLICT", "memory store or eviction plan changed since preview; run the add command again for a fresh digest");
      }
    };
    let facts = [...loaded.facts];
    let superseded: MemoryFact | null = null;
    if (input.supersedes !== undefined) {
      const targetFact = facts.find((fact) => fact.id === input.supersedes);
      if (!targetFact) throw new MemoryStoreError("MEMORY_SUPERSEDES_MISSING", "superseded fact was not found in this tier");
      superseded = targetFact;
      facts = facts.filter((fact) => fact.id !== targetFact.id);
    }
    const duplicate = findDuplicate(facts, category, scopes, statement);
    if (duplicate && !superseded) {
      const revision = revisionFor(null, [], duplicate.id);
      checkRevision(revision);
      return { status: "duplicate", fact: duplicate, superseded: null, evicted: [], warnings, revision };
    }
    if (superseded) {
      const conflict = facts.find((fact) => fact.category === category && sameScope(fact.scope_paths, scopes) && similarity(statement, fact.statement) >= 0.80);
      if (conflict) throw new MemoryStoreError("MEMORY_CONFLICT", "replacement collides with a different active fact; review is required");
    }
    const otherPath = tier === "global" ? paths.projectFacts : paths.userFacts;
    const otherDiagnostics: MemoryDiagnostic[] = [];
    const mayReadOther = tier === "project" || input.trusted === true;
    const other = mayReadOther && fs.existsSync(otherPath)
      ? decodeFacts(tier === "global" ? "project" : "user", otherPath, tier === "global" ? paths.workspace : paths.home, tier === "global" ? MEMORY_LIMITS.projectBytes : MEMORY_LIMITS.userBytes, otherDiagnostics, tier === "global" ? "project" : "global")
      : { facts: [] as MemoryFact[] };
    const existingIds = new Set([
      ...facts.map((fact) => fact.id),
      ...other.facts.map((fact) => fact.id),
      ...(superseded ? [superseded.id] : []),
    ]);
    const id = makeId(existingIds);
    const pinned = input.pinned ?? superseded?.pinned ?? false;
    const fact: MemoryFact = {
      id, category, scope_paths: scopes, statement, source, confidence, pinned,
      tokens: estimateFactTokens(statement), created_at: nowText, last_used_at: nowText, use_count: 0,
      supersedes: superseded?.id ?? null,
    };
    // Validate the assembled record (including scope paths and metadata) before any preview or publication decision.
    if (scrubFact(fact).unsafe) throw new MemoryStoreError("MEMORY_SECRET", "sensitive content cannot be stored as memory");
    const proposed = [...facts, fact];
    checkPinCap(proposed, tier);
    let kept = proposed;
    let evicted: MemoryFact[] = [];
    if (tier === "global") {
      try { encodeMemory("user", proposed); } catch { throw new MemoryStoreError("MEMORY_FULL", "operator memory is full; run /memory prune"); }
    } else {
      const overflow = evictProjectFacts(proposed, id, now.getTime());
      kept = overflow.kept;
      evicted = overflow.evicted;
    }
    checkPinCap(kept, tier);
    const revision = revisionFor(superseded?.id ?? null, evicted.map((item) => item.id));
    checkRevision(revision);
    if (input.dryRun === true) {
      return { status: "added", fact, superseded, evicted, warnings, revision };
    }
    if (tier === "project") {
      const ignoreWarning = requireProjectIgnorePolicy(paths.workspace, true);
      if (ignoreWarning) warnings.push(ignoreWarning);
    }
    const archive = tier === "global" ? paths.operatorArchive : paths.projectArchive;
    const displaced = [...evicted, ...(superseded ? [superseded] : [])];
    if (displaced.length) {
      const newActive = encodeMemory(kind, kept);
      const newArchive = archiveContentBytes(root, archive, displaced);
      publishAddTransaction(paths, tier, root, target, newActive, archive, newArchive);
    } else {
      publishFactStore(paths, tier, root, kind, target, kept);
    }
    if (evicted.length) warnings.push(`evicted ${evicted.length} unpinned fact(s) to stay within the project store cap`);
    return { status: "added", fact, superseded, evicted, warnings, revision };
  };
  // Dry-run previews are read-only: they must not create the lock directory or any store state in a fresh HOME.
  return input.dryRun === true ? compute() : withMemoryLock(paths, tier, compute);
}

export interface FactMutationInput {
  readonly workspace: string;
  readonly homeDir: string;
  readonly trusted?: boolean;
  readonly tier?: MemoryTier;
  readonly id: string;
}

const AMBIGUOUS_TARGET = (id: string): string => `fact id exists in both global and project memory; use global:${id} or project:${id}`;

function factTierLocation(paths: MemoryPaths, tier: MemoryTier): { kind: MemoryFactKind; target: string; root: string; limit: number; archive: string } {
  return tier === "global"
    ? { kind: "user", target: paths.userFacts, root: paths.home, limit: MEMORY_LIMITS.userBytes, archive: paths.operatorArchive }
    : { kind: "project", target: paths.projectFacts, root: paths.workspace, limit: MEMORY_LIMITS.projectBytes, archive: paths.projectArchive };
}

/** Resolve an optional qualified tier without guessing when a bare ID exists in both stores. */
function resolveFactTier(input: FactMutationInput): MemoryTier | null {
  if (input.tier) return input.tier;
  const paths = memoryPaths(input.workspace, input.homeDir, { resolveProject: input.trusted === true });
  const tiers: MemoryTier[] = input.trusted === true ? ["global", "project"] : ["global"];
  const hits: MemoryTier[] = [];
  for (const tier of tiers) {
    const { kind, target, root, limit } = factTierLocation(paths, tier);
    const diagnostics: MemoryDiagnostic[] = [];
    const loaded = decodeFacts(kind, target, root, limit, diagnostics, tier);
    if (loaded.blocked) throw new MemoryStoreError("MEMORY_STORE_INVALID", "existing memory records must be repaired before continuing");
    if (loaded.facts.some((fact) => fact.id === input.id)) hits.push(tier);
  }
  if (hits.length > 1) throw new MemoryStoreError("MEMORY_TARGET_AMBIGUOUS", AMBIGUOUS_TARGET(input.id));
  return hits[0] ?? null;
}

function deleteTierHasCandidate(paths: MemoryPaths, tier: MemoryTier, id: string): boolean {
  const { kind, target, root, limit, archive } = factTierLocation(paths, tier);
  const stateFile = deleteStatePath(paths, tier);
  try {
    if (readDeleteState(stateFile, root).some((entry) => entry.id === id && entry.tier === tier && entry.stage === "prepared" && entry.fact)) return true;
  } catch {
    // Invalid private metadata cannot authorize a preview; mutation reports the journal error.
  }
  const diagnostics: MemoryDiagnostic[] = [];
  const loaded = decodeFacts(kind, target, root, limit, diagnostics, tier);
  if (loaded.blocked) throw new MemoryStoreError("MEMORY_STORE_INVALID", "existing memory records must be repaired before deleting");
  if (loaded.facts.some((fact) => fact.id === id)) return true;
  return findArchivedFact(root, archive, id, tier) !== null;
}

/** Resolve a deletion target's tier; reject a bare ID that exists in both stores. */
function resolveDeleteTier(input: FactMutationInput): MemoryTier | null {
  if (input.tier) return input.tier;
  const paths = memoryPaths(input.workspace, input.homeDir, { resolveProject: input.trusted === true });
  const tiers: MemoryTier[] = input.trusted === true ? ["global", "project"] : ["global"];
  const hits = tiers.filter((tier) => deleteTierHasCandidate(paths, tier, input.id));
  if (hits.length > 1) throw new MemoryStoreError("MEMORY_TARGET_AMBIGUOUS", AMBIGUOUS_TARGET(input.id));
  return hits[0] ?? null;
}

interface ArchiveSnapshot {
  readonly matches: number;
  readonly digest: string;
}

function readArchiveSnapshot(root: string, archive: string, id: string): ArchiveSnapshot {
  const read = readBoundedRegular(archive, MEMORY_LIMITS.archiveBytes, root);
  if (read.status === "absent") return { matches: 0, digest: "absent" };
  if (read.status !== "ok") throw new MemoryStoreError("MEMORY_ARCHIVE_INVALID", "memory archive is not readable; deletion requires archive access");
  const bytes = read.bytes!;
  let matches = 0;
  for (const line of bytes.toString("utf8").split("\n")) {
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as { id?: unknown };
      if (parsed.id === id) matches++;
    } catch {
      // Keep unrelated malformed lines untouched; the digest binds the exact archive state.
    }
  }
  return { matches, digest: createHash("sha256").update(bytes).digest("hex") };
}

function findArchivedFact(root: string, archive: string, id: string, tier: MemoryTier): { fact: MemoryFact; snapshot: ArchiveSnapshot } | null {
  const read = readBoundedRegular(archive, MEMORY_LIMITS.archiveBytes, root);
  if (read.status === "absent") return null;
  if (read.status !== "ok") throw new MemoryStoreError("MEMORY_ARCHIVE_INVALID", "memory archive is not readable; deletion requires archive access");
  const bytes = read.bytes!;
  let matches = 0;
  let fact: MemoryFact | undefined;
  for (const line of bytes.toString("utf8").split("\n")) {
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as { id?: unknown };
      if (parsed.id !== id) continue;
      matches++;
      const candidate = parsed as MemoryFact;
      encodeMemory(tier === "global" ? "user" : "project", [candidate]);
      fact = candidate;
    } catch {
      // Keep counting matches; a malformed matching record cannot serve as the preview fact.
    }
  }
  if (!matches) return null;
  if (!fact) throw new MemoryStoreError("MEMORY_ARCHIVE_INVALID", "archived record for the target id is malformed");
  return { fact, snapshot: { matches, digest: createHash("sha256").update(bytes).digest("hex") } };
}

/** Purge every archive record matching `id`; fail closed on an unreadable archive and return the purged count. */
function purgeArchiveId(paths: MemoryPaths, root: string, archive: string, id: string): number {
  const read = readBoundedRegular(archive, MEMORY_LIMITS.archiveBytes, root);
  if (read.status === "absent") return 0;
  if (read.status !== "ok") throw new MemoryStoreError("MEMORY_ARCHIVE_INVALID", "memory archive is not readable; deletion was not committed");
  const bytes = read.bytes!;
  const lines: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) {
      lines.push(bytes.subarray(start, i + 1));
      start = i + 1;
    }
  }
  if (start < bytes.length) lines.push(bytes.subarray(start));
  const kept: Buffer[] = [];
  let purged = 0;
  for (const lineBytes of lines) {
    let matches = false;
    try {
      const line = lineBytes[lineBytes.length - 1] === 0x0a ? lineBytes.subarray(0, -1).toString("utf8") : lineBytes.toString("utf8");
      const parsed = JSON.parse(line) as { id?: unknown };
      matches = parsed.id === id;
    } catch {
      matches = false;
    }
    if (matches) purged++;
    else kept.push(lineBytes);
  }
  if (purged === 0) return 0;
  const dir = path.dirname(archive);
  ensureContainedDirectory(root, dir);
  if (!contained(root, archive)) throw new MemoryStoreError("MEMORY_PATH_ESCAPE", "archive escapes its authorized root");
  const temp = path.join(dir, `.evicted.${randomUUID()}.tmp`);
  let renamed = false;
  try {
    const output = Buffer.concat(kept);
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      writeFully(fd, output, "Could not rewrite memory archive");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, archive);
    renamed = true;
    fsyncDirectoryDurably(dir);
  } catch {
    if (!renamed) { try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {} }
    throw new MemoryStoreError("MEMORY_ARCHIVE_FAILED", "memory archive could not be rewritten; deletion was not committed");
  }
  const verify = readBoundedRegular(archive, MEMORY_LIMITS.archiveBytes, root);
  if (verify.status !== "ok") throw new MemoryStoreError("MEMORY_DELETE_INCOMPLETE", "memory archive purge could not be verified; deletion was not committed");
  let verifyStart = 0;
  const verifyLines: Buffer[] = [];
  for (let i = 0; i < verify.bytes!.length; i++) {
    if (verify.bytes![i] === 0x0a) {
      verifyLines.push(verify.bytes!.subarray(verifyStart, i + 1));
      verifyStart = i + 1;
    }
  }
  if (verifyStart < verify.bytes!.length) verifyLines.push(verify.bytes!.subarray(verifyStart));
  for (const lineBytes of verifyLines) {
    try {
      const line = lineBytes[lineBytes.length - 1] === 0x0a ? lineBytes.subarray(0, -1).toString("utf8") : lineBytes.toString("utf8");
      const parsed = JSON.parse(line) as { id?: unknown };
      if (parsed.id === id) throw new MemoryStoreError("MEMORY_DELETE_INCOMPLETE", "memory archive still contains the deleted record; deletion was not committed");
    } catch (error) {
      if (error instanceof MemoryStoreError) throw error;
    }
  }
  return purged;
}

function archiveDigestAfterPurge(root: string, archive: string, id: string): string {
  const read = readBoundedRegular(archive, MEMORY_LIMITS.archiveBytes, root);
  if (read.status === "absent") return "absent";
  if (read.status !== "ok") throw new MemoryStoreError("MEMORY_ARCHIVE_INVALID", "memory archive is not readable; deletion requires archive access");
  const bytes = read.bytes!;
  const lines: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0a) {
      lines.push(bytes.subarray(start, i + 1));
      start = i + 1;
    }
  }
  if (start < bytes.length) lines.push(bytes.subarray(start));
  const kept: Buffer[] = [];
  for (const lineBytes of lines) {
    let matches = false;
    try {
      const line = lineBytes[lineBytes.length - 1] === 0x0a ? lineBytes.subarray(0, -1).toString("utf8") : lineBytes.toString("utf8");
      matches = (JSON.parse(line) as { id?: unknown }).id === id;
    } catch {}
    if (!matches) kept.push(lineBytes);
  }
  return bytesDigest(Buffer.concat(kept));
}

export interface MemoryDeletePreview {
  readonly id: string;
  readonly tier: MemoryTier;
  readonly fact: MemoryFact;
  readonly pinned: boolean;
  readonly archiveMatches: number;
  readonly revision: string;
}

function deleteRevision(paths: MemoryPaths, tier: MemoryTier, fact: MemoryFact, snapshot: ArchiveSnapshot): string {
  return createHash("sha256").update(JSON.stringify({
    schemaVersion: 1, tier, destination: storeDestinationIdentity(paths, tier), fact,
    archiveMatches: snapshot.matches, archiveDigest: snapshot.digest,
  })).digest("hex");
}

function locateDeleteTarget(input: FactMutationInput, tier: MemoryTier): { tier: MemoryTier; fact: MemoryFact; snapshot: ArchiveSnapshot; revision: string } | null {
  const paths = memoryPaths(input.workspace, input.homeDir, { resolveProject: tier === "project" && input.trusted === true });
  const { kind, target, root, limit, archive } = factTierLocation(paths, tier);
  const diagnostics: MemoryDiagnostic[] = [];
  const loaded = decodeFacts(kind, target, root, limit, diagnostics, tier);
  if (loaded.blocked) throw new MemoryStoreError("MEMORY_STORE_INVALID", "existing memory records must be repaired before deleting");
  const fact = loaded.facts.find((item) => item.id === input.id);
  if (!fact) return null;
  const snapshot = readArchiveSnapshot(root, archive, input.id);
  return { tier, fact, snapshot, revision: deleteRevision(paths, tier, fact, snapshot) };
}

/** Read-only preview of an explicit deletion: exact tier, fact, pin, archive matches and fresh target digest. */
export function previewMemoryDelete(input: FactMutationInput): MemoryDeletePreview {
  const targetTier = resolveDeleteTier(input);
  const paths = memoryPaths(input.workspace, input.homeDir, { resolveProject: targetTier === "project" && input.trusted === true });
  const eligible = targetTier !== null && !(targetTier === "project" && input.trusted !== true);
  // A prepared deletion is authoritative for preview and confirmation, even if archive/active stages partially moved.
  if (eligible) {
    const tier = targetTier!;
    const root = tier === "global" ? paths.home : paths.workspace;
    let entries: DeleteStateEntry[] = [];
    try {
      entries = readDeleteState(deleteStatePath(paths, tier), root);
    } catch {
      // Invalid private metadata cannot authorize a preview.
    }
    const entry = entries.find((item) => item.id === input.id && item.tier === tier && item.stage === "prepared" && item.fact);
    if (entry?.fact) {
      if (entry.destination !== storeDestinationIdentity(paths, tier)) {
        throw new MemoryStoreError("MEMORY_DELETE_CONFLICT", "prepared deletion belongs to a different memory store; refusing to preview recovery");
      }
      return Object.freeze({
        id: entry.fact.id,
        tier,
        fact: entry.fact,
        pinned: entry.fact.pinned,
        archiveMatches: entry.archiveMatches,
        revision: entry.revision,
      });
    }
    const located = locateDeleteTarget(input, tier);
    if (located) {
      return Object.freeze({
        id: located.fact.id,
        tier: located.tier,
        fact: located.fact,
        pinned: located.fact.pinned,
        archiveMatches: located.snapshot.matches,
        revision: located.revision,
      });
    }
    const { root: tierRoot, archive } = factTierLocation(paths, tier);
    const archived = findArchivedFact(tierRoot, archive, input.id, tier);
    if (archived) {
      return Object.freeze({
        id: archived.fact.id,
        tier,
        fact: archived.fact,
        pinned: archived.fact.pinned,
        archiveMatches: archived.snapshot.matches,
        revision: deleteRevision(paths, tier, archived.fact, archived.snapshot),
      });
    }
  }
  if (input.trusted !== true) throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found (project memory requires a trusted workspace)");
  throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found");
}

export interface DeleteMemoryFactInput extends FactMutationInput {
  /** Digest from previewMemoryDelete; rechecked under the owner lock before any mutation. */
  readonly expectedRevision?: string;
  readonly now?: Date;
}

export interface DeleteMemoryFactResult {
  readonly fact: MemoryFact;
  readonly tier: MemoryTier;
  readonly archiveMatches: number;
  readonly archivePurged: number;
  readonly warnings: readonly string[];
}

/** Confirmed recoverable deletion: journal intent, purge archive first, remove active, persist private tombstone. */
export function deleteMemoryFactDetailed(input: DeleteMemoryFactInput): DeleteMemoryFactResult {
  const paths = memoryPaths(input.workspace, input.homeDir, { resolveProject: input.trusted === true && input.tier !== "global" });
  const attempt = (tier: MemoryTier): DeleteMemoryFactResult | "not_found" | "untrusted" => {
    if (tier === "project" && input.trusted !== true) return "untrusted";
    const kind: MemoryFactKind = tier === "global" ? "user" : "project";
    const target = tier === "global" ? paths.userFacts : paths.projectFacts;
    const root = tier === "global" ? paths.home : paths.workspace;
    const limit = tier === "global" ? MEMORY_LIMITS.userBytes : MEMORY_LIMITS.projectBytes;
    const archive = tier === "global" ? paths.operatorArchive : paths.projectArchive;
    const stateFile = deleteStatePath(paths, tier);
    return withMemoryLock(paths, tier, () => {
      if (fs.existsSync(transactionPath(paths, tier))) {
        if (tier === "project") requireProjectIgnorePolicy(paths.workspace, true);
        reconcileAddTransaction(paths, tier, root);
      }
      const entriesBefore = readDeleteState(stateFile, root);
      const recovering = entriesBefore.find((entry) => entry.id === input.id && entry.tier === tier && entry.stage === "prepared");
      if (recovering && input.expectedRevision !== undefined && input.expectedRevision !== recovering.revision) {
        throw new MemoryStoreError("MEMORY_REVISION_CONFLICT", "memory target changed since preview; run the command again for a fresh digest");
      }
      const reconciled = reconcilePreparedDeletes(paths, tier, root);
      if (recovering) {
        const fact = reconciled.recovered.get(input.id) ?? recovering.fact;
        if (fact) {
          const remaining = readArchiveSnapshot(root, archive, input.id).matches;
          const retryPurged = reconciled.archivePurgedByFact.get(input.id) ?? 0;
          return {
            fact, tier, archiveMatches: recovering.archiveMatches,
            archivePurged: remaining === 0 ? Math.max(recovering.archiveMatches, retryPurged) : retryPurged,
            warnings: remaining === 0 ? [] : ["MEMORY_DELETE_INCOMPLETE: matching archive records remain after recovery"],
          };
        }
        throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found");
      }
      const diagnostics: MemoryDiagnostic[] = [];
      const loaded = decodeFacts(kind, target, root, limit, diagnostics, tier);
      if (loaded.blocked) throw new MemoryStoreError("MEMORY_STORE_INVALID", "existing memory records must be repaired before deleting");
      const index = loaded.facts.findIndex((fact) => fact.id === input.id);
      const archived = index < 0 ? findArchivedFact(root, archive, input.id, tier) : null;
      if (index < 0 && !archived) return "not_found" as const;
      const targetFact = index >= 0 ? loaded.facts[index]! : archived!.fact;
      const snapshot = index >= 0 ? readArchiveSnapshot(root, archive, input.id) : archived!.snapshot;
      const revision = deleteRevision(paths, tier, targetFact, snapshot);
      if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
        throw new MemoryStoreError("MEMORY_REVISION_CONFLICT", "memory target changed since preview; run the command again for a fresh digest");
      }
      const warnings: string[] = [];
      if (tier === "project") {
        const ignoreWarning = requireProjectIgnorePolicy(paths.workspace, true);
        if (ignoreWarning) warnings.push(ignoreWarning);
      }
      const entries = readDeleteState(stateFile, root).filter((entry) => entry.id !== input.id);
      const activeBefore = readOptionalRegular(target, limit, root);
      const oldActiveDigest = bytesDigest(activeBefore);
      const newActiveDigest = index >= 0
        ? bytesDigest(encodeMemory(kind, loaded.facts.filter((fact) => fact.id !== input.id)))
        : oldActiveDigest;
      const oldArchiveDigest = snapshot.digest;
      const newArchiveDigest = archiveDigestAfterPurge(root, archive, input.id);
      const prepared: DeleteStateEntry = {
        id: input.id, tier, revision, archiveMatches: snapshot.matches, stage: "prepared", destination: storeDestinationIdentity(paths, tier), fact: targetFact,
        oldActiveDigest, newActiveDigest, oldArchiveDigest, newArchiveDigest,
      };
      const preparedEntries = boundDeleteEntries([...entries, prepared]);
      writeDeleteState(stateFile, root, preparedEntries);
      // Archive purge is published and verified before the active record is removed. If anything below fails,
      // pausing admission suppresses the ID; a retry can still find the active/archive record and finish the purge.
      const archivePurged = purgeArchiveId(paths, root, archive, input.id);
      if (index >= 0) {
        const kept = loaded.facts.filter((fact) => fact.id !== input.id);
        writeCanonical(paths, root, target, kind, kept);
      }
      const tombstone: DeleteStateEntry = { id: prepared.id, tier: prepared.tier, revision: prepared.revision, archiveMatches: prepared.archiveMatches, stage: "complete" };
      writeDeleteState(stateFile, root, boundDeleteEntries([...entries, tombstone]));
      return {
        fact: targetFact,
        tier,
        archiveMatches: snapshot.matches,
        archivePurged,
        warnings: [...warnings, ...(archivePurged < snapshot.matches ? ["MEMORY_DELETE_INCOMPLETE: some matching archive records could not be removed"] : [])],
      };
    });
  };
  const targetTier = resolveDeleteTier(input);
  if (targetTier === null) {
    if (input.trusted !== true) throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found (project memory requires a trusted workspace)");
    throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found");
  }
  const result = attempt(targetTier);
  if (result === "untrusted") throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found (project memory requires a trusted workspace)");
  if (result === "not_found") throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found");
  return result;
}

function pinRevision(paths: MemoryPaths, tier: MemoryTier, fact: MemoryFact, requestedPinned: boolean): string {
  return createHash("sha256").update(JSON.stringify({
    schemaVersion: 1, tier, destination: storeDestinationIdentity(paths, tier), fact,
    currentPinned: fact.pinned, requestedPinned,
  })).digest("hex");
}

export interface MemoryPinPreview {
  readonly tier: MemoryTier;
  readonly fact: MemoryFact;
  readonly pinned: boolean;
  readonly revision: string;
}

export function previewMemoryPin(input: FactMutationInput & { readonly pinned: boolean }): MemoryPinPreview {
  const targetTier = resolveFactTier(input);
  if (!targetTier) {
    if (input.trusted !== true) throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found (project memory requires a trusted workspace)");
    throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found");
  }
  if (targetTier === "project" && input.trusted !== true) throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found (project memory requires a trusted workspace)");
  const paths = memoryPaths(input.workspace, input.homeDir, { resolveProject: targetTier === "project" && input.trusted === true });
  const { kind, target, root, limit } = factTierLocation(paths, targetTier);
  const diagnostics: MemoryDiagnostic[] = [];
  const loaded = decodeFacts(kind, target, root, limit, diagnostics, targetTier);
  if (loaded.blocked) throw new MemoryStoreError("MEMORY_STORE_INVALID", "existing memory records must be repaired before writing");
  const fact = loaded.facts.find((item) => item.id === input.id);
  if (!fact) throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found");
  return Object.freeze({ tier: targetTier, fact, pinned: input.pinned, revision: pinRevision(paths, targetTier, fact, input.pinned) });
}

export function setMemoryPin(input: FactMutationInput & { readonly pinned: boolean; readonly expectedRevision?: string }): MemoryFact {
  const targetTier = resolveFactTier(input);
  if (!targetTier) {
    if (input.trusted !== true) throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found (project memory requires a trusted workspace)");
    throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found");
  }
  if (targetTier === "project" && input.trusted !== true) throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found (project memory requires a trusted workspace)");
  const paths = memoryPaths(input.workspace, input.homeDir, { resolveProject: targetTier === "project" && input.trusted === true });
  const { kind, target, root, limit } = factTierLocation(paths, targetTier);
  return withMemoryLock(paths, targetTier, () => {
    if (fs.existsSync(transactionPath(paths, targetTier))) {
      if (targetTier === "project") requireProjectIgnorePolicy(paths.workspace, true);
      reconcileAddTransaction(paths, targetTier, root);
    }
    reconcilePreparedDeletes(paths, targetTier, root);
    const diagnostics: MemoryDiagnostic[] = [];
    const loaded = decodeFacts(kind, target, root, limit, diagnostics, targetTier);
    if (loaded.blocked) throw new MemoryStoreError("MEMORY_STORE_INVALID", "existing memory records must be repaired before writing");
    const index = loaded.facts.findIndex((fact) => fact.id === input.id);
    if (index < 0) throw new MemoryStoreError("MEMORY_NOT_FOUND", "fact was not found");
    const revision = pinRevision(paths, targetTier, loaded.facts[index]!, input.pinned);
    if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
      throw new MemoryStoreError("MEMORY_REVISION_CONFLICT", "memory fact or pin state changed since preview; run the command again for a fresh digest");
    }
    const next = loaded.facts.map((fact, i) => i === index ? { ...fact, pinned: input.pinned } : fact);
    checkPinCap(next, targetTier);
    if (targetTier === "project") requireProjectIgnorePolicy(paths.workspace, true);
    publishFactStore(paths, targetTier, root, kind, target, next);
    return next[index]!;
  });
}

export function deleteMemoryFact(input: DeleteMemoryFactInput): MemoryFact {
  return deleteMemoryFactDetailed(input).fact;
}

export interface PruneMemoryInput {
  readonly workspace: string;
  readonly homeDir: string;
  readonly trusted?: boolean;
  readonly tier?: MemoryTier;
  readonly dryRun?: boolean;
  readonly expectedRevision?: string;
  readonly now?: Date;
}

export interface PruneMemoryResult {
  readonly tier: MemoryTier;
  readonly dryRun: boolean;
  readonly candidates: readonly MemoryFact[];
  readonly removed: readonly MemoryFact[];
  /** Pinned records retained by prune; reported so previews explain why they are not candidates. */
  readonly retainedPins: readonly MemoryFact[];
  readonly warnings: readonly string[];
  readonly revision: string;
}

export function pruneMemoryFacts(input: PruneMemoryInput): PruneMemoryResult {
  const tier = input.tier === "global" ? "global" : "project";
  if (tier === "project" && input.trusted !== true) throw new MemoryStoreError("MEMORY_UNTRUSTED", "project memory requires a trusted workspace");
  const paths = memoryPaths(input.workspace, input.homeDir, { resolveProject: tier === "project" });
  const kind: MemoryFactKind = tier === "global" ? "user" : "project";
  const target = tier === "global" ? paths.userFacts : paths.projectFacts;
  const root = tier === "global" ? paths.home : paths.workspace;
  const limit = tier === "global" ? MEMORY_LIMITS.userBytes : MEMORY_LIMITS.projectBytes;
  const nowMs = (input.now ?? new Date()).getTime();
  const select = (facts: readonly MemoryFact[]): MemoryFact[] => {
    const stale = facts.filter((fact) => !fact.pinned && fact.category === "build_env" && (() => {
      const used = Date.parse(fact.last_used_at);
      return !Number.isFinite(used) || nowMs - used > MEMORY_LIMITS.staleEnvDays * 86_400_000;
    })());
    const staleIds = new Set(stale.map((fact) => fact.id));
    const seen = new Map<string, MemoryFact[]>();
    const duplicates: MemoryFact[] = [];
    // Stale records are already scheduled for removal; duplicate survivors must come only from facts that remain.
    for (const fact of [...facts].sort((a, b) => scoreOf(b, nowMs) - scoreOf(a, nowMs) || a.id.localeCompare(b.id))) {
      if (fact.pinned || staleIds.has(fact.id)) continue;
      const key = `${fact.category}\0${fact.scope_paths.join("\0")}`;
      const group = seen.get(key) ?? [];
      if (group.some((existing) => isDuplicateStatement(fact.statement, existing.statement))) {
        duplicates.push(fact);
      } else {
        group.push(fact);
        seen.set(key, group);
      }
    }
    const ids = new Set([...stale, ...duplicates].map((fact) => fact.id));
    return facts.filter((fact) => ids.has(fact.id));
  };
  const revisionOf = (facts: readonly MemoryFact[], candidates: readonly MemoryFact[]): string =>
    createHash("sha256").update(JSON.stringify({
      schemaVersion: 1, tier, destination: storeDestinationIdentity(paths, tier), facts, candidates: candidates.map((fact) => fact.id),
    })).digest("hex");
  const read = (): { facts: MemoryFact[]; candidates: MemoryFact[]; retainedPins: MemoryFact[]; revision: string } => {
    const diagnostics: MemoryDiagnostic[] = [];
    const loaded = decodeFacts(kind, target, root, limit, diagnostics, tier);
    if (loaded.blocked) throw new MemoryStoreError("MEMORY_STORE_INVALID", "existing memory records must be repaired before pruning");
    const facts = [...loaded.facts];
    const candidates = select(facts);
    const retainedPins = facts.filter((fact) => fact.pinned);
    return { facts, candidates, retainedPins, revision: revisionOf(facts, candidates) };
  };
  const initial = read();
  if (input.dryRun) return { tier, dryRun: true, candidates: initial.candidates, removed: [], retainedPins: initial.retainedPins, warnings: [], revision: initial.revision };
  return withMemoryLock(paths, tier, () => {
    if (fs.existsSync(transactionPath(paths, tier))) {
      if (tier === "project") requireProjectIgnorePolicy(paths.workspace, true);
      reconcileAddTransaction(paths, tier, root);
    }
    reconcilePreparedDeletes(paths, tier, root);
    const current = read();
    if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
      throw new MemoryStoreError("MEMORY_REVISION_CONFLICT", "prune candidates changed since preview; run the prune preview again");
    }
    const ids = new Set(current.candidates.map((fact) => fact.id));
    const kept = current.facts.filter((fact) => !ids.has(fact.id));
    if (kept.length !== current.facts.length) {
      if (tier === "project") requireProjectIgnorePolicy(paths.workspace, true);
      publishFactStore(paths, tier, root, kind, target, kept);
    }
    return { tier, dryRun: false, candidates: current.candidates, removed: current.candidates, retainedPins: current.retainedPins, warnings: [], revision: current.revision };
  });
}

export function saveWorkingState(input: { workspace: string; homeDir: string; trusted?: boolean; state: WorkingState }): void {
  if (input.trusted !== true) throw new MemoryStoreError("MEMORY_UNTRUSTED", "working state requires a trusted workspace");
  if (!secretFree(JSON.stringify(input.state))) throw new MemoryStoreError("MEMORY_SECRET", "sensitive content cannot be stored in working state");
  const paths = memoryPaths(input.workspace, input.homeDir);
  requireProjectIgnorePolicy(paths.workspace, true);
  writeCanonical(paths, paths.workspace, paths.working, "working", input.state);
}

function sessionDigestFileName(sessionId: string): string {
  const safe = /^[A-Za-z0-9_-]{1,128}$/.test(sessionId) &&
    !/^(CON|NUL|AUX|PRN|COM[1-9]|LPT[1-9])$/i.test(sessionId);
  return safe ? `${sessionId}.json` : `sha256-${createHash("sha256").update(sessionId).digest("hex")}.json`;
}

export interface SessionDigestRetention {
  readonly pruned: number;
  readonly incomplete: boolean;
}

function deleteSessionDigestFiles(paths: MemoryPaths, names: readonly string[]): SessionDigestRetention {
  let pruned = 0;
  let incomplete = false;
  for (const stale of names) {
    const file = path.join(paths.sessionsDir, stale);
    try {
      if (!contained(paths.workspace, file)) { incomplete = true; continue; }
      fs.unlinkSync(file);
      if (fs.existsSync(file)) { incomplete = true; continue; }
      pruned++;
    } catch {
      incomplete = true;
    }
  }
  return { pruned, incomplete };
}

function decodeCanonicalSessionDigests(paths: MemoryPaths, names: readonly string[]): Array<{ name: string; digest: SessionDigest }> {
  const decoded: Array<{ name: string; digest: SessionDigest }> = [];
  const storeId = storeDestinationIdentity(paths, "project");
  for (const name of names) {
    const diagnostics: MemoryDiagnostic[] = [];
    const digest = decodeSingle("digest", path.join(paths.sessionsDir, name), paths.workspace, MEMORY_LIMITS.digestBytes, "session", `.nexus/memory/sessions/${name}`, diagnostics);
    if (digest && digest.store_id === storeId && path.basename(name) === name && name === sessionDigestFileName(digest.session_id)) decoded.push({ name, digest });
  }
  return decoded;
}

export function saveSessionDigest(input: { workspace: string; homeDir: string; trusted?: boolean; digest: SessionDigest }): SessionDigestRetention {
  if (input.trusted !== true) throw new MemoryStoreError("MEMORY_UNTRUSTED", "session digests require a trusted workspace");
  if (!secretFree(JSON.stringify(input.digest))) throw new MemoryStoreError("MEMORY_SECRET", "sensitive content cannot be stored in session digest");
  // Validate the incoming record before touching the directory or removing any retained record on publication failure.
  encodeMemory("digest", input.digest);
  const paths = memoryPaths(input.workspace, input.homeDir);
  const storeId = storeDestinationIdentity(paths, "project");
  const storedDigest: SessionDigest = { ...input.digest, store_id: storeId };
  // Binding adds serialized bytes; reject an oversized stored form before retention recovery can prune anything.
  encodeMemory("digest", storedDigest);
  const name = sessionDigestFileName(input.digest.session_id);
  let retention: SessionDigestRetention = { pruned: 0, incomplete: true };
  withMemoryLock(paths, "project", () => {
    requireProjectIgnorePolicy(paths.workspace, true);
    const sessionsState = inspectContainedDirectory(paths.workspace, paths.sessionsDir);
    if (sessionsState !== "ok" && sessionsState !== "absent") {
      throw new MemoryStoreError("MEMORY_RETENTION_INCOMPLETE", "session digest directory cannot be verified for retention; no new digest was written");
    }
    const destination = path.join(paths.sessionsDir, name);
    const destinationExists = fs.lstatSync(destination, { throwIfNoEntry: false }) !== undefined;
    let replacesLegacyDestination = false;
    if (destinationExists) {
      const diagnostics: MemoryDiagnostic[] = [];
      const existingDestination = decodeSingle("digest", destination, paths.workspace, MEMORY_LIMITS.digestBytes, "session", `.nexus/memory/sessions/${name}`, diagnostics);
      if (!existingDestination || existingDestination.session_id !== input.digest.session_id || (existingDestination.store_id !== undefined && existingDestination.store_id !== storeId)) {
        throw new MemoryStoreError("MEMORY_DIGEST_CONFLICT", "session digest destination belongs to a different or unreadable session; refusing to overwrite");
      }
      replacesLegacyDestination = existingDestination.store_id === undefined;
    }
    if (sessionsState === "absent") {
      writeCanonical(paths, paths.workspace, destination, "digest", storedDigest);
      retention = { pruned: 0, incomplete: false };
      return;
    }
    // Read the bounded snapshot before publication; pruning uses this snapshot plus the incoming digest after publish.
    let scan = sessionDigestScan(paths.sessionsDir);
    let recoveredPruned = 0;
    let recoveryIncomplete = false;
    if (scan.truncated) {
      // A publish interrupted before its post-publication unlink can leave exactly one extra entry over a scan bound.
      // Finish that retention under the lock before deciding whether a new write has room.
      const recoveryScan = sessionDigestScan(paths.sessionsDir, 1);
      if (recoveryScan.truncated) {
        throw new MemoryStoreError("MEMORY_RETENTION_INCOMPLETE", "session digest directory exceeds the bounded retention scan; no new digest was written");
      }
      const recoveryExisting = decodeCanonicalSessionDigests(paths, recoveryScan.names);
      const recoverySorted = [...recoveryExisting].sort((a, b) => b.digest.timestamp.localeCompare(a.digest.timestamp) || a.digest.session_id.localeCompare(b.digest.session_id));
      const keepNames = new Set(recoverySorted.slice(0, MEMORY_LIMITS.sessionDigests).map((entry) => entry.name));
      const staleNames = recoveryExisting.filter((entry) => !keepNames.has(entry.name)).map((entry) => entry.name).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      if (staleNames.length) {
        const recovered = deleteSessionDigestFiles(paths, staleNames);
        recoveredPruned = recovered.pruned;
        recoveryIncomplete = recovered.incomplete;
      }
      scan = sessionDigestScan(paths.sessionsDir);
      if (scan.truncated) {
        throw new MemoryStoreError("MEMORY_RETENTION_INCOMPLETE", "session digest directory exceeds the bounded retention scan; no new digest was written");
      }
    }
    const existing = decodeCanonicalSessionDigests(paths, scan.names);
    const candidates = existing.filter((entry) => entry.name !== name).map((entry) => ({ ...entry }));
    candidates.push({ name, digest: input.digest });
    candidates.sort((a, b) => b.digest.timestamp.localeCompare(a.digest.timestamp) || a.digest.session_id.localeCompare(b.digest.session_id));
    const retainedNames = new Set(candidates.slice(0, MEMORY_LIMITS.sessionDigests).map((entry) => entry.name));
    const retainedExistingCount = candidates.slice(0, MEMORY_LIMITS.sessionDigests).filter((entry) => entry.name !== name).length;
    const retainedIncoming = retainedNames.has(name) ? 1 : 0;
    // The authorized unbound legacy destination is omitted from canonical records but replaced by this write.
    const replacedLegacyEntry = replacesLegacyDestination ? 1 : 0;
    const nonOwnedEntries = scan.entriesRead - existing.length - replacedLegacyEntry;
    const nonOwnedJsonNames = scan.names.length - existing.length - replacedLegacyEntry;
    const finalEntries = nonOwnedEntries + retainedExistingCount + retainedIncoming;
    const finalJsonNames = nonOwnedJsonNames + retainedExistingCount + retainedIncoming;
    // Account for the incoming entry and planned prune: post-retention state must remain within both scan bounds.
    if (finalEntries >= SESSION_ENTRY_SCAN_LIMIT || finalJsonNames > SESSION_SCAN_LIMIT) {
      throw new MemoryStoreError("MEMORY_RETENTION_INCOMPLETE", "session digest directory has no room within the bounded retention scan; no new digest was written");
    }
    // Publish before pruning, retaining the ten newest records; a failed publication leaves every existing record intact.
    writeCanonical(paths, paths.workspace, destination, "digest", storedDigest);
    const toDelete = new Set<string>();
    for (const entry of existing) if (!retainedNames.has(entry.name)) toDelete.add(entry.name);
    if (!retainedNames.has(name)) toDelete.add(name);
    const pruned = deleteSessionDigestFiles(paths, [...toDelete].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    retention = { pruned: recoveredPruned + pruned.pruned, incomplete: recoveryIncomplete || pruned.incomplete };
  });
  return retention;
}

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";
import { echoInput } from "./echo_input.js";
import { envWithoutConfiguredHooks } from "./git_hook_guard.js";
import { tryStateStoreGuard } from "./state_store_guard.js";
import { ensurePrivateDir, writePrivateFile, fsyncDirectoryDurably } from "./durable_file.js";

export const DEFAULT_RETENTION_MAX_AGE_DAYS = 90; // DEC-11
export const DEFAULT_RETENTION_MAX_SIZE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB (DEC-11)
export const DEFAULT_AUTO_GC_TIME_BUDGET_MS = 2000; // 2 seconds (DEC-11)

export type RetentionItemKind = "task" | "session" | "checkpoint" | "flight";

export interface RetentionItem {
  kind: RetentionItemKind;
  id: string;
  primaryFile: string;
  associatedFiles: string[];
  /** Exact file identities captured by planning; changed records must be replanned. */
  fileIdentities?: Record<string, string | null>;
  primaryIdentity?: string;
  /** Checkpoint directory identities bind execution to the tree scanned by planning. */
  checkpointStateRootIdentity?: string;
  checkpointRootIdentity?: string;
  checkpointPartitionIdentity?: string;
  checkpointSnapshotsIdentity?: string;
  checkpointSnapshotRelativePath?: string;
  checkpointSnapshotIdentity?: string;
  /** Missing envelope tracked when collecting an orphaned companion group. */
  recordFile?: string;
  orphan?: boolean;
  workspace?: string;
  gitRef?: string;
  sizeBytes: number;
  mtimeMs: number;
  pinned?: boolean;
  protectionUnknown?: boolean;
  current?: boolean;
  testPollution?: boolean;
  reason?: "expired_age" | "size_cap_exceeded" | "test_pollution";
}

export interface RetentionPolicyOptions {
  maxAgeDays?: number;
  maxSizeBytes?: number;
  dryRun?: boolean;
  onlyTestPollution?: boolean;
  timeBudgetMs?: number;
  deadline?: number;
  currentSessionId?: string;
  home?: string;
  /** Root holding `tasks/` and `sessions/`. Defaults to `NEXUS_STATE_DIR` when no explicit `home` is given. */
  stateDir?: string;
  workspace?: string;
}

/**
 * The state root the task and session stores live under: an explicit `stateDir`, else `NEXUS_STATE_DIR` (which the
 * stores honour) unless the caller named a `home`, else `<home>/.nexus`. Checkpoints, flights and the GC state stay
 * under `<home>/.nexus`: they are located independently of the task and session stores.
 */
export function resolveStateRoot(options: { home?: string; stateDir?: string }): string {
  if (options.stateDir) return options.stateDir;
  if (!options.home && process.env.NEXUS_STATE_DIR) return process.env.NEXUS_STATE_DIR;
  return path.join(options.home || os.homedir(), ".nexus");
}

export interface RetentionPlan {
  reclaimableItems: RetentionItem[];
  protectionUnknownItems: RetentionItem[];
  reclaimableBytes: number;
  reclaimableCount: number;
  totalScannedBytes: number;
  totalScannedCount: number;
  byKind: Record<RetentionItemKind, { count: number; bytes: number }>;
  timedOut: boolean;
  durationMs: number;
}

export interface GcExecutionResult {
  dryRun: boolean;
  scannedCount: number;
  scannedBytes: number;
  deletedCount: number;
  deletedBytes: number;
  deletedItems: RetentionItem[];
  byKind: Record<RetentionItemKind, { count: number; bytes: number }>;
  errors: Array<{ path: string; error: string }>;
  timedOut: boolean;
  durationMs: number;
}

export interface GcState {
  version: 1;
  acknowledged: boolean;
  acknowledgedAt?: string;
  lastRunAt?: string;
  lastRunSummary?: {
    scannedCount: number;
    deletedCount: number;
    deletedBytes: number;
    durationMs: number;
  };
}

/**
 * The shapes test helpers give their throwaway directories: `fs.mkdtemp(<temp root>/<prefix>-)` appends exactly six
 * random `[A-Za-z0-9]` characters. `nexus-app-test-` (app tests) and `nexus-test-<kind>-` (home, shards, pkg) are the
 * current prefixes; `perm-ws-` and `perm-home-` are the legacy permission-suite ones. None can be told apart from a
 * real project without the random tail, so a bare prefix selects nothing.
 */
const TEST_DIRECTORY_SHAPE = /^(?:nexus-app-test|nexus-test-[a-z]{2,12}|perm-(?:ws|home))-[A-Za-z0-9]{6}$/;

/**
 * A workspace that only a test run creates: exactly one generated directory (see above) directly under the temp root
 * (`/tmp` or this process's `os.tmpdir()`). The match is on the literal, already-normal absolute path: a trailing slash,
 * a nested path, `.`/`..` segments, a different case or a relative path is not a test record. Selection is opt-in
 * (`gc --only-test-pollution`) and still skips pinned and current records.
 */
export function isTestPollutionPath(wsPath?: string): boolean {
  if (typeof wsPath !== "string" || !path.posix.isAbsolute(wsPath)) return false;
  const base = path.posix.basename(wsPath);
  const parent = path.posix.dirname(wsPath);
  if (wsPath !== `${parent === "/" ? "" : parent}/${base}`) return false;
  const roots = new Set(["/tmp", os.tmpdir().replace(/\/+$/, "")]);
  return roots.has(parent) && TEST_DIRECTORY_SHAPE.test(base);
}

function safeStat(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function fileObjectIdentity(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.mode}`;
}

function directoryIdentity(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}`;
}

function computeDirSize(dir: string, deadline?: number): number {
  let size = 0;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (deadline && Date.now() >= deadline) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        size += computeDirSize(full, deadline);
      } else if (entry.isFile()) {
        const s = safeStat(full);
        if (s) size += s.size;
      }
    }
  } catch {}
  return size;
}

function isCompanionJsonName(name: string): boolean {
  return (
    name.endsWith(".diff-ledger.json")
    || name.endsWith(".review-snapshot.json")
    || name.endsWith(".review-ledger.json")
  );
}

/** Index companion files once; scanning all names for every task would be quadratic. */
function recordCompanions(directory: string, names: string[], deadline?: number): {
  records: Map<string, { files: string[]; bytes: number; mtimeMs: number }>;
  timedOut: boolean;
} {
  const records = new Map<string, { files: string[]; bytes: number; mtimeMs: number }>();
  for (const name of names) {
    if (deadline && Date.now() >= deadline) return { records, timedOut: true };
    let identity: string | undefined;
    let directoryCompanion = false;
    if (name.endsWith(".messages.jsonl")) identity = name.slice(0, -".messages.jsonl".length);
    else if (name.endsWith(".history.jsonl")) identity = name.slice(0, -".history.jsonl".length);
    else if (name.endsWith(".approvals.jsonl")) identity = name.slice(0, -".approvals.jsonl".length);
    else if (name.endsWith(".diff-ledger.json")) identity = name.slice(0, -".diff-ledger.json".length);
    else if (name.endsWith(".review-snapshot.json")) identity = name.slice(0, -".review-snapshot.json".length);
    else if (name.endsWith(".review-ledger.json")) identity = name.slice(0, -".review-ledger.json".length);
    else if (name.endsWith(".diffs")) {
      identity = name.slice(0, -".diffs".length);
      directoryCompanion = true;
    } else identity = /^(.+)\.json\.pre-migration-v(?:0|[1-9]\d*)$/.exec(name)?.[1];
    if (!identity) continue;
    const file = path.join(directory, name);
    try {
      const stat = fs.lstatSync(file);
      // A per-operation diff directory is a companion; a link of that name is never followed or collected.
      if (directoryCompanion ? !stat.isDirectory() : !stat.isFile()) continue;
      const record = records.get(identity) ?? { files: [], bytes: 0, mtimeMs: 0 };
      record.files.push(file);
      record.bytes += directoryCompanion ? computeDirSize(file, deadline) : stat.size;
      record.mtimeMs = Math.max(record.mtimeMs, stat.mtimeMs);
      records.set(identity, record);
    } catch { /* A concurrently removed companion is already absent. */ }
  }
  return { records, timedOut: false };
}

/** Retain/account for failed first publications and interrupted cleanup without inventing an age grace. */
function orphanCompanions(
  directory: string, names: string[], records: Map<string, { files: string[]; bytes: number; mtimeMs: number }>,
  kind: "task" | "session", currentSessionId?: string, deadline?: number, liveIds: ReadonlySet<string> = new Set(),
): { items: RetentionItem[]; timedOut: boolean } {
  const present = new Set(names), items: RetentionItem[] = [];
  for (const [id, record] of records) {
    if (deadline && Date.now() >= deadline) return { items, timedOut: true };
    if (present.has(`${id}.json`) || liveIds.has(id) || !/^[A-Za-z0-9._-]{1,160}$/.test(id) || id === "." || id === "..") continue;
    const primaryFile = record.files[0];
    items.push({ kind, id, primaryFile, primaryIdentity: fileIdentity(primaryFile) ?? undefined,
      recordFile: path.join(directory, `${id}.json`), orphan: true,
      associatedFiles: record.files.slice(1), sizeBytes: record.bytes, mtimeMs: record.mtimeMs,
      current: currentSessionId === id });
  }
  return { items, timedOut: false };
}

interface EnvelopeMetadata {
  workspace?: string;
  pinned: boolean;
  protectionKnown: boolean;
  sessionId?: string;
  taskId?: string;
  id?: string;
}

const MAX_DIRECT_ENVELOPE_READ_BYTES = 64 * 1024; // 64 KiB
const MAX_SCAN_CHUNK_BYTES = 64 * 1024; // 64 KiB
const MAX_METADATA_KEY_BYTES = 128; // All recognized keys fit even when fully JSON-escaped.
const MAX_METADATA_VALUE_BYTES = 24 * 1024; // A 4 KiB path with every byte JSON-escaped.

function readEnvelopeMetadata(
  filePath: string,
  stat: fs.Stats,
  deadline?: number
): { metadata: EnvelopeMetadata; timedOut: boolean } {
  if (deadline && Date.now() >= deadline) {
    return { metadata: { pinned: true, protectionKnown: false }, timedOut: true };
  }

  // Bounded streaming scanner for large legacy/unmigrated files.
  // Avoids buffering multi-megabyte inline messages or allocating memory proportional to file size.
  let fd: number | undefined;
  let timedOut = false;
  const result: EnvelopeMetadata = { pinned: false, protectionKnown: false };
  const buf = Buffer.alloc(MAX_SCAN_CHUNK_BYTES);
  let unknownMetadata = false;

  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) throw new Error("Envelope metadata requires a regular file");
    // The planning stat is only a hint: an atomic publication can replace that
    // file before open. Even growth after fstat cannot make this read unbounded.
    if (stat.size <= MAX_DIRECT_ENVELOPE_READ_BYTES && opened.size <= MAX_DIRECT_ENVELOPE_READ_BYTES) {
      const small = Buffer.alloc(MAX_DIRECT_ENVELOPE_READ_BYTES + 1);
      let size = 0;
      while (size < small.length) {
        const count = fs.readSync(fd, small, size, small.length - size, size);
        if (!count) break;
        size += count;
      }
      if (size <= MAX_DIRECT_ENVELOPE_READ_BYTES) {
        const parsed = JSON.parse(small.subarray(0, size).toString("utf8"));
        const pinKnown = true;
        return { metadata: {
          workspace: typeof parsed.workspacePath === "string" ? parsed.workspacePath : (typeof parsed.workspace === "string" ? parsed.workspace : undefined),
          pinned: Boolean(parsed.pinned),
          protectionKnown: pinKnown,
          sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : undefined,
          taskId: typeof parsed.taskId === "string" ? parsed.taskId : undefined,
          id: typeof parsed.id === "string" ? parsed.id : undefined,
        }, timedOut: false };
      }
      // Positional reads leave fd at offset zero for the streaming fallback.
    }
    let depth = 0;
    let rootClosed = false;
    let inString = false;
    let escaped = false;
    let key = "";
    let inKey = false;
    let afterColon = false;
    let val = "";
    let inValString = false;
    let stringOverflow = false;
    let scalar = "";
    const stringFields = new Set(["workspace", "workspacePath", "sessionId", "taskId", "id", "pinned"]);
    const decodeString = (raw: string): string => JSON.parse('"' + Buffer.from(raw, "latin1").toString("utf8") + '"');
    const appendByte = (byte: number) => {
      if (inKey) {
        if (key.length < MAX_METADATA_KEY_BYTES) key += String.fromCharCode(byte);
        else stringOverflow = true;
      } else if (inValString) {
        if (val.length < MAX_METADATA_VALUE_BYTES) val += String.fromCharCode(byte);
        else stringOverflow = true;
      }
    };
    const finishPinnedScalar = () => {
      if (!scalar) return;
      try {
        const value = JSON.parse(scalar);
        result.pinned = Boolean(value);
      } catch { unknownMetadata = true; result.pinned = true; }
      scalar = ""; key = ""; afterColon = false;
    };

    while (true) {
      if (deadline && Date.now() >= deadline) {
        timedOut = true;
        break;
      }
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;

      for (let i = 0; i < bytesRead; i++) {
        const byte = buf[i];
        if (inString) {
          if (escaped) {
            escaped = false;
            appendByte(byte);
          } else if (byte === 92) { // \
            appendByte(byte); // Preserve the escape for JSON.parse, including chunk boundaries.
            escaped = true;
          } else if (byte === 34) { // "
            inString = false;
            if (inKey) {
              inKey = false;
              key = stringOverflow ? "" : decodeString(key);
              afterColon = false;
            } else if (inValString) {
              inValString = false;
              if (stringOverflow) unknownMetadata = true;
              else {
                const value = decodeString(val);
                if (key === "workspace" || key === "workspacePath") result.workspace = value;
                else if (key === "sessionId") result.sessionId = value;
                else if (key === "taskId") result.taskId = value;
                else if (key === "id") result.id = value;
                else if (key === "pinned") result.pinned = Boolean(value);
              }
              key = "";
              val = "";
            }
          } else {
            appendByte(byte);
          }
          continue;
        }

        if (byte === 34) { // "
          inString = true;
          if (depth === 1 && !afterColon) {
            inKey = true;
            key = "";
            stringOverflow = false;
          } else if (depth === 1 && afterColon) {
            inValString = stringFields.has(key);
            val = "";
            stringOverflow = false;
          }
          continue;
        }

        if (byte === 123 || byte === 91) { // { or [
          if (depth === 1 && afterColon && key === "pinned") {
            // Valid JSON arrays and objects are truthy under the established
            // persisted semantics. The outer JSON parser is intentionally
            // avoided for large envelopes, so conservatively preserve them.
            result.pinned = true; key = ""; afterColon = false;
          }
          depth++;
          continue;
        }
        if (byte === 125 || byte === 93) { // } or ]
          if (depth === 1) finishPinnedScalar();
          depth--;
          if (depth === 0) { rootClosed = true; break; }
          continue;
        }

        if (depth === 1) {
          if (byte === 58) { // :
            afterColon = true;
          } else if (byte === 44) { // ,
            finishPinnedScalar();
            afterColon = false;
            key = "";
          } else if (afterColon && key === "pinned") {
            if (byte === 32 || byte === 9 || byte === 10 || byte === 13) finishPinnedScalar();
            else if (scalar.length < MAX_METADATA_KEY_BYTES) scalar += String.fromCharCode(byte);
            else unknownMetadata = true;
          }
        }
      }
      if (depth === 0) break;
    }
    if (!rootClosed || unknownMetadata) result.pinned = true;
    if (rootClosed && !unknownMetadata) result.protectionKnown = true;
  } catch {
    // Unknown protection metadata always fails closed. Collection must never
    // infer an unpinned record from a failed or malformed read.
    result.pinned = true;
    result.protectionKnown = false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }

  return { metadata: unknownMetadata ? { ...result, pinned: true, protectionKnown: false } : result, timedOut };
}

export function scanTasks(tasksDir: string, checkTestPollution: boolean = false, deadline?: number, currentSessionId?: string): { items: RetentionItem[]; timedOut: boolean } {
  const items: RetentionItem[] = [];
  let timedOut = false;
  if (!fs.existsSync(tasksDir)) return { items, timedOut };

  try {
    const entries = fs.readdirSync(tasksDir);
    const companions = recordCompanions(tasksDir, entries, deadline);
    if (companions.timedOut) return { items: [], timedOut: true };
    for (const name of entries) {
      if (deadline && Date.now() >= deadline) {
        timedOut = true;
        break;
      }
      if (!name.endsWith(".json") || name === "index.json" || name.startsWith(".corrupt-") || isCompanionJsonName(name)) continue;

      const fullPath = path.join(tasksDir, name);
      const stat = safeStat(fullPath);
      if (!stat || !stat.isFile()) continue;

      const cleanId = name.replace(/\.json$/, "");
      const companion = companions.records.get(cleanId);
      const totalSize = stat.size + (companion?.bytes ?? 0);
      const associatedFiles = companion?.files ?? [];

      let isPollution = false;
      let ws: string | undefined;
      let pinned = false, current = currentSessionId === cleanId;
      const { metadata, timedOut: readTimedOut } = readEnvelopeMetadata(fullPath, stat, deadline);
      if (readTimedOut) {
        timedOut = true;
        break;
      }
      ws = metadata.workspace;
      pinned = metadata.pinned;
      current ||= Boolean(currentSessionId && currentSessionId === (metadata.sessionId || metadata.id));
      isPollution = checkTestPollution && isTestPollutionPath(ws);

      items.push({
        kind: "task",
        id: cleanId,
        primaryFile: fullPath,
        primaryIdentity: statIdentity(stat),
        associatedFiles,
        workspace: ws,
        pinned, protectionUnknown: !metadata.protectionKnown, current,
        sizeBytes: totalSize,
        mtimeMs: stat.mtimeMs,
        testPollution: isPollution,
      });
    }
    const orphans = orphanCompanions(tasksDir, entries, companions.records, "task", currentSessionId, deadline);
    items.push(...orphans.items); timedOut ||= orphans.timedOut;
  } catch {}

  return { items, timedOut };
}

export function scanSessions(
  sessionsDir: string,
  currentSessionId?: string,
  checkTestPollution: boolean = false,
  deadline?: number
): { items: RetentionItem[]; timedOut: boolean } {
  const items: RetentionItem[] = [];
  let timedOut = false;
  if (!fs.existsSync(sessionsDir)) return { items, timedOut };
  let entries: string[];
  try { entries = fs.readdirSync(sessionsDir); } catch { return { items, timedOut }; }
  const companions = recordCompanions(sessionsDir, entries, deadline);
  if (companions.timedOut) return { items: [], timedOut: true };
  const liveIds = new Set<string>();
  for (const name of entries) {
    if (deadline && Date.now() >= deadline) { timedOut = true; break; }
    if (!name.endsWith(".json") || name === "index.json" || name.startsWith(".corrupt-") || isCompanionJsonName(name)) continue;
    const primaryFile = path.join(sessionsDir, name);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(primaryFile); } catch { continue; }
    if (!stat.isFile()) continue;
    const physicalId = name.slice(0, -".json".length);
    const { metadata, timedOut: readTimedOut } = readEnvelopeMetadata(primaryFile, stat, deadline);
    if (readTimedOut) { timedOut = true; break; }
    const aliases = new Set([physicalId, metadata.taskId, metadata.sessionId, metadata.id]
      .filter((value): value is string => typeof value === "string" && value.length > 0));
    for (const alias of aliases) liveIds.add(alias);
    const associated = new Set<string>();
    for (const alias of aliases) for (const file of companions.records.get(alias)?.files ?? []) associated.add(file);
    const associatedFiles = [...associated];
    const companionBytes = associatedFiles.reduce((total, file) => {
      try {
        const companionStat = fs.lstatSync(file);
        return total + (companionStat.isDirectory() ? computeDirSize(file, deadline) : companionStat.size);
      } catch { return total; }
    }, 0);
    const realId = metadata.sessionId || metadata.taskId || metadata.id || physicalId;
    const workspace = metadata.workspace;
    items.push({
      kind: "session", id: realId, primaryFile, primaryIdentity: statIdentity(stat), associatedFiles,
      workspace, sizeBytes: stat.size + companionBytes,
      mtimeMs: Math.max(stat.mtimeMs, ...associatedFiles.map(file => safeStat(file)?.mtimeMs ?? 0)),
      pinned: metadata.pinned, protectionUnknown: !metadata.protectionKnown,
      current: Boolean(currentSessionId && aliases.has(currentSessionId)),
      testPollution: checkTestPollution ? isTestPollutionPath(workspace) : false,
    });
  }
  const orphans = orphanCompanions(sessionsDir, entries, companions.records, "session", currentSessionId, deadline, liveIds);
  items.push(...orphans.items);
  timedOut ||= orphans.timedOut;
  return { items, timedOut };
}

export function scanCheckpoints(checkpointsBaseDir: string, deadline?: number): { items: RetentionItem[]; timedOut: boolean } {
  const items: RetentionItem[] = [];
  let timedOut = false;
  const normalizedBaseDir = path.resolve(checkpointsBaseDir);
  const stateRootPath = path.dirname(normalizedBaseDir);
  if (!fs.existsSync(normalizedBaseDir)) return { items, timedOut };

  let checkpointsRoot: string;
  let stateRootIdentity: string;
  let checkpointRootIdentity: string;
  try {
    const stateStat = fs.lstatSync(stateRootPath);
    const rootStat = fs.lstatSync(normalizedBaseDir);
    if (!stateStat.isDirectory() || stateStat.isSymbolicLink()) return { items, timedOut };
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return { items, timedOut };
    if (fs.realpathSync(stateRootPath) !== stateRootPath) return { items, timedOut };
    checkpointsRoot = fs.realpathSync(normalizedBaseDir);
    if (checkpointsRoot !== normalizedBaseDir) return { items, timedOut };
    stateRootIdentity = directoryIdentity(stateStat);
    checkpointRootIdentity = directoryIdentity(rootStat);
  } catch {
    return { items, timedOut };
  }

  try {
    const hashDirs = fs.readdirSync(checkpointsRoot);
    for (const hashDir of hashDirs) {
      if (deadline && Date.now() >= deadline) {
        timedOut = true;
        break;
      }
      const dirPath = path.join(checkpointsRoot, hashDir);
      let canonicalDir: string;
      let partitionIdentity: string;
      try {
        const dirStat = fs.lstatSync(dirPath);
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;
        canonicalDir = fs.realpathSync(dirPath);
        if (canonicalDir !== dirPath) continue;
        partitionIdentity = directoryIdentity(dirStat);
      } catch {
        continue;
      }

      const files = fs.readdirSync(canonicalDir);
      for (const file of files) {
        if (deadline && Date.now() >= deadline) {
          timedOut = true;
          break;
        }
        if (!file.endsWith(".json")) continue;
        const jsonPath = path.join(canonicalDir, file);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(jsonPath);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.isSymbolicLink()) continue;

        const cpId = file.replace(/\.json$/, "");
        let gitRef: string | undefined;
        let ws: string | undefined;
        let snapshotRelativePath: string | undefined;
        let snapshotIdentity: string | undefined;
        let snapshotsRootIdentity: string | undefined;
        let snapSize = 0;
        const associatedFiles: string[] = [];

        try {
          const content = fs.readFileSync(jsonPath, "utf8");
          const data = JSON.parse(content);
          gitRef = data.gitRef;
          ws = data.workspace;
          // `snapshotDir` is untrusted state-file metadata and retention deletes it recursively.
          // Accept only this record's snapshot under a real (not symlinked) snapshots directory.
          if (data.snapshotDir && typeof data.snapshotDir === "string" && path.isAbsolute(data.snapshotDir) && fs.existsSync(data.snapshotDir)) {
            try {
              const snapshotsPath = path.join(canonicalDir, "snapshots");
              const rootStat = fs.lstatSync(snapshotsPath);
              const validRecordId = cpId.length > 0 && cpId !== "." && cpId !== ".." && !cpId.includes("/") && !cpId.includes("\\");
              if (validRecordId && rootStat.isDirectory() && !rootStat.isSymbolicLink()) {
                const snapshotsRoot = fs.realpathSync(snapshotsPath);
                if (snapshotsRoot === snapshotsPath) {
                  const expected = path.join(snapshotsRoot, cpId);
                  const realSnapshot = fs.realpathSync(data.snapshotDir);
                  if (realSnapshot === expected || realSnapshot.startsWith(expected + path.sep)) {
                    const relativeSnapshot = path.relative(snapshotsRoot, realSnapshot);
                    const snapshotStat = fs.lstatSync(realSnapshot);
                    if (relativeSnapshot && !relativeSnapshot.startsWith(`..${path.sep}`) && relativeSnapshot !== ".." &&
                        !path.isAbsolute(relativeSnapshot) && !snapshotStat.isSymbolicLink() &&
                        (snapshotStat.isDirectory() || snapshotStat.isFile())) {
                      snapshotRelativePath = relativeSnapshot;
                      snapshotIdentity = fileObjectIdentity(snapshotStat);
                      snapshotsRootIdentity = directoryIdentity(rootStat);
                      snapSize = computeDirSize(realSnapshot, deadline);
                      associatedFiles.push(realSnapshot);
                    }
                  }
                }
              }
            } catch {
              // Missing/unresolvable/symlinked snapshots directory: leave the path untouched.
            }
          }
        } catch {}

        items.push({
          kind: "checkpoint",
          id: cpId,
          primaryFile: jsonPath,
          associatedFiles,
          primaryIdentity: statIdentity(stat),
          checkpointStateRootIdentity: stateRootIdentity,
          checkpointRootIdentity,
          checkpointPartitionIdentity: partitionIdentity,
          checkpointSnapshotsIdentity: snapshotsRootIdentity,
          checkpointSnapshotRelativePath: snapshotRelativePath,
          checkpointSnapshotIdentity: snapshotIdentity,
          workspace: ws,
          gitRef,
          sizeBytes: stat.size + snapSize,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  } catch {}

  return { items, timedOut };
}

export function scanFlights(flightsDir: string, deadline?: number): { items: RetentionItem[]; timedOut: boolean } {
  const items: RetentionItem[] = [];
  let timedOut = false;
  if (!fs.existsSync(flightsDir)) return { items, timedOut };
  try {
    for (const file of fs.readdirSync(flightsDir)) {
      if (deadline && Date.now() >= deadline) { timedOut = true; break; }
      if (!file.endsWith(".flightlog")) continue;
      const fullPath = path.join(flightsDir, file);
      let stat: fs.Stats;
      try { stat = fs.lstatSync(fullPath); } catch { continue; }
      if (!stat.isFile()) continue;
      let closed = false;
      try {
        // Inspect a bounded tail only. A terminal event is the last non-empty
        // record, regardless of how many resumed session_start events precede it.
        const fd = fs.openSync(fullPath, "r");
        try {
          const length = Math.min(stat.size, 64 * 1024);
          const buffer = Buffer.alloc(length);
          fs.readSync(fd, buffer, 0, length, Math.max(0, stat.size - length));
          const lines = buffer.toString("utf8").split("\n").filter(line => line.trim());
          const last = lines.at(-1);
          if (last) {
            try {
              const event = JSON.parse(last);
              closed = event?.type === "session_end";
            } catch {}
          }
        } finally { fs.closeSync(fd); }
      } catch {}
      items.push({
        kind: "flight", id: file.slice(0, -".flightlog".length), primaryFile: fullPath,
        primaryIdentity: statIdentity(stat), associatedFiles: [], sizeBytes: stat.size, mtimeMs: stat.mtimeMs,
        // A recent unterminated log may have an active writer. Old abandoned
        // logs remain eligible by age even when they lack a terminal event.
        current: !closed && Date.now() - stat.mtimeMs < 60 * 60 * 1000,
      });
    }
  } catch {}
  return { items, timedOut };
}

function statIdentity(stat: fs.Stats): string {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

function fileIdentity(file: string): string | null {
  try {
    const stat = fs.lstatSync(file);
    return statIdentity(stat);
  } catch (error: any) { if (error.code === "ENOENT") return null; throw error; }
}

function captureRecordIdentities(item: RetentionItem): void {
  if (item.kind === "flight") {
    item.fileIdentities = { [item.primaryFile]: fileIdentity(item.primaryFile) };
    if (item.primaryIdentity !== item.fileIdentities[item.primaryFile]) item.fileIdentities[item.primaryFile] = "changed-during-scan";
    return;
  }
  if (item.kind !== "task" && item.kind !== "session") return;
  const recordFile = item.recordFile ?? item.primaryFile;
  const stem = recordFile.replace(/\.json$/, "");
  const files = new Set([recordFile, item.primaryFile, ...item.associatedFiles,
    `${stem}.messages.jsonl`, `${stem}.history.jsonl`, `${stem}.approvals.jsonl`, `${stem}.diff-ledger.json`,
    `${stem}.review-snapshot.json`, `${stem}.review-ledger.json`, `${stem}.diffs`,
    `${recordFile}.pre-migration-v0`, `${recordFile}.pre-migration-v1`]);
  item.fileIdentities = Object.fromEntries([...files].map(file => [file, fileIdentity(file)]));
  // A record replaced between scan and identity capture must never inherit the
  // old record's expiry decision. Force execution to skip and replan it.
  if (item.primaryIdentity !== item.fileIdentities[item.primaryFile]) item.fileIdentities[item.primaryFile] = "changed-during-scan";
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const BYTES_PER_MIB = 1024 * 1024;

function isWholeLimit(value: unknown, unit: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && Number.isSafeInteger(value * unit);
}

/** Reject a retention limit that is not a whole, non-negative number whose converted value is still a safe integer. */
export function assertRetentionLimits(options: Pick<RetentionPolicyOptions, "maxAgeDays" | "maxSizeBytes">): void {
  const { maxAgeDays, maxSizeBytes } = options;
  if (maxAgeDays !== undefined && !isWholeLimit(maxAgeDays, MS_PER_DAY)) {
    throw new RangeError(`Invalid maxAgeDays ${echoInput(maxAgeDays)}: expected a whole number of days from 0 to ${Math.floor(Number.MAX_SAFE_INTEGER / MS_PER_DAY)}.`);
  }
  if (maxSizeBytes !== undefined && !isWholeLimit(maxSizeBytes, 1)) {
    throw new RangeError(`Invalid maxSizeBytes ${echoInput(maxSizeBytes)}: expected a whole number of bytes from 0 to ${Number.MAX_SAFE_INTEGER}.`);
  }
}

/** Parse a command-line `--max-age-days` / `--max-size-mb` value: digits only, and safe once converted. */
export function parseRetentionLimit(raw: string, unit: "days" | "mib"): number {
  const factor = unit === "days" ? MS_PER_DAY : BYTES_PER_MIB;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!isWholeLimit(value, factor)) {
    const max = Math.floor(Number.MAX_SAFE_INTEGER / factor);
    throw new RangeError(`expected a whole number from 0 to ${max} ${unit === "days" ? "days" : "MiB"}`);
  }
  return value;
}

/**
 * Plan garbage collection according to age, size cap, and test pollution rules (REQ-PER-102, DEC-11).
 */
export function planRetention(options: RetentionPolicyOptions = {}): RetentionPlan {
  assertRetentionLimits(options);
  const startTime = Date.now();
  const home = options.home || os.homedir();
  const maxAgeDays = options.maxAgeDays !== undefined ? options.maxAgeDays : DEFAULT_RETENTION_MAX_AGE_DAYS;
  const maxSizeBytes = options.maxSizeBytes !== undefined ? options.maxSizeBytes : DEFAULT_RETENTION_MAX_SIZE_BYTES;
  const deadline = options.deadline !== undefined
    ? options.deadline
    : (options.timeBudgetMs !== undefined ? startTime + options.timeBudgetMs : undefined);

  const nexusDir = path.join(home, ".nexus");
  const stateRoot = resolveStateRoot(options);
  const tasksDir = path.join(stateRoot, "tasks");
  const sessionsDir = path.join(stateRoot, "sessions");
  const checkpointsDir = path.join(nexusDir, "checkpoints");
  const flightsDir = options.workspace ? path.join(options.workspace, ".nexus", "flights") : path.join(nexusDir, "flights");

  let timedOut = false;

  const { items: tasks, timedOut: tOut1 } = scanTasks(tasksDir, Boolean(options.onlyTestPollution), deadline, options.currentSessionId);
  if (tOut1) timedOut = true;

  const { items: sessions, timedOut: tOut2 } = scanSessions(sessionsDir, options.currentSessionId, Boolean(options.onlyTestPollution), deadline);
  if (tOut2) timedOut = true;

  const { items: checkpoints, timedOut: tOut3 } = scanCheckpoints(checkpointsDir, deadline);
  if (tOut3) timedOut = true;

  const { items: flights, timedOut: tOut4 } = scanFlights(flightsDir, deadline);
  if (tOut4) timedOut = true;

  const allItems: RetentionItem[] = [...tasks, ...sessions, ...checkpoints, ...flights];

  let totalScannedBytes = 0;
  for (const item of allItems) {
    if (deadline && Date.now() >= deadline) {
      timedOut = true;
      break;
    }
    captureRecordIdentities(item);
    totalScannedBytes += item.sizeBytes;
  }

  const reclaimable: RetentionItem[] = [];
  const reclaimableSet = new Set<string>();

  // Case 1: --only-test-pollution
  if (options.onlyTestPollution) {
    for (const item of allItems) {
      if (deadline && Date.now() >= deadline) {
        timedOut = true;
        break;
      }
      if (item.testPollution && !item.pinned && !item.current) {
        item.reason = "test_pollution";
        reclaimable.push(item);
        reclaimableSet.add(item.primaryFile);
      }
    }
  } else {
    // Case 2: General retention policy (age + size cap)
    const cutoffAgeMs = startTime - maxAgeDays * 24 * 60 * 60 * 1000;

    // Phase A: Expired by age
    for (const item of allItems) {
      if (deadline && Date.now() >= deadline) {
        timedOut = true;
        break;
      }
      if (item.pinned || item.current) continue;
      if (item.mtimeMs < cutoffAgeMs) {
        item.reason = "expired_age";
        reclaimable.push(item);
        reclaimableSet.add(item.primaryFile);
      }
    }

    // Phase B: Size cap enforcement
    let survivingBytes = 0;
    const survivingCandidates: RetentionItem[] = [];

    if (!timedOut) {
      for (const item of allItems) {
        if (deadline && Date.now() >= deadline) {
          timedOut = true;
          break;
        }
        if (reclaimableSet.has(item.primaryFile)) continue;
        survivingBytes += item.sizeBytes;
        if (!item.pinned && !item.current) {
          survivingCandidates.push(item);
        }
      }
    }

    if (!timedOut && survivingBytes > maxSizeBytes) {
      // Sort oldest first
      survivingCandidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of survivingCandidates) {
        if (deadline && Date.now() >= deadline) {
          timedOut = true;
          break;
        }
        if (survivingBytes <= maxSizeBytes && !(maxSizeBytes === 0 && item.sizeBytes === 0)) break;
        item.reason = "size_cap_exceeded";
        reclaimable.push(item);
        reclaimableSet.add(item.primaryFile);
        survivingBytes -= item.sizeBytes;
      }
    }
  }

  const byKind: Record<RetentionItemKind, { count: number; bytes: number }> = {
    task: { count: 0, bytes: 0 },
    session: { count: 0, bytes: 0 },
    checkpoint: { count: 0, bytes: 0 },
    flight: { count: 0, bytes: 0 },
  };

  let reclaimableBytes = 0;
  for (const item of reclaimable) {
    if (deadline && Date.now() >= deadline) {
      timedOut = true;
      break;
    }
    reclaimableBytes += item.sizeBytes;
    byKind[item.kind].count++;
    byKind[item.kind].bytes += item.sizeBytes;
  }

  return {
    reclaimableItems: reclaimable,
    protectionUnknownItems: allItems.filter(item => item.protectionUnknown),
    reclaimableBytes,
    reclaimableCount: reclaimable.length,
    totalScannedBytes,
    totalScannedCount: allItems.length,
    byKind,
    timedOut,
    durationMs: Date.now() - startTime,
  };
}

/**
 * Execute retention plan: removes eligible files and git refs (REQ-PER-102, DEC-11).
 */
export function executeRetention(plan: RetentionPlan, options: { dryRun?: boolean; timeBudgetMs?: number; deadline?: number } = {}): GcExecutionResult {
  const directories = [...new Set(plan.reclaimableItems.filter(item => item.kind === "task" || item.kind === "session").map(item => path.dirname(item.primaryFile)))].sort();
  const busy = new Set<string>();
  function locked(index: number): GcExecutionResult {
    if (options.dryRun || index === directories.length) {
      return executeRetentionLocked({ ...plan, reclaimableItems: plan.reclaimableItems.filter(item => !busy.has(path.dirname(item.primaryFile))) }, options);
    }
    const directory = directories[index];
    let result: ReturnType<typeof tryStateStoreGuard<GcExecutionResult>>;
    let entered = false;
    try { result = tryStateStoreGuard(directory, () => { entered = true; return locked(index + 1); }); }
    catch (error: any) {
      if (entered) throw error;
      // Preserve records when a store cannot be safely locked.
      busy.add(directory);
      const next = locked(index + 1);
      next.errors.push({ path: directory, error: error?.message || String(error) });
      return next;
    }
    if (result.acquired) return result.value;
    busy.add(directory);
    const next = locked(index + 1);
    next.errors.push({ path: directory, error: "State store is busy; collection skipped" });
    return next;
  }
  return locked(0);
}

function procFdPath(fd: number, child?: string): string {
  return child === undefined ? `/proc/self/fd/${fd}` : `/proc/self/fd/${fd}/${child}`;
}

function directoryOpenFlags(): number {
  if (process.platform !== "linux" || !fs.constants.O_DIRECTORY || !fs.constants.O_NOFOLLOW || !fs.existsSync("/proc/self/fd")) {
    throw new Error("Race-resistant checkpoint cleanup is unavailable on this platform; checkpoint was preserved");
  }
  return fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
}

function openDirectoryNoFollow(target: string, expectedIdentity: string): number {
  const flags = directoryOpenFlags();
  const absolute = path.resolve(target);
  const root = path.parse(absolute).root;
  let currentFd = fs.openSync(root, flags);
  try {
    for (const component of path.relative(root, absolute).split(path.sep).filter(Boolean)) {
      const nextFd = fs.openSync(procFdPath(currentFd, component), flags);
      fs.closeSync(currentFd);
      currentFd = nextFd;
    }
    const stat = fs.fstatSync(currentFd);
    if (!stat.isDirectory() || directoryIdentity(stat) !== expectedIdentity) {
      throw new Error("Checkpoint state directory changed since planning; checkpoint was preserved");
    }
    const result = currentFd;
    currentFd = -1;
    return result;
  } finally {
    if (currentFd >= 0) fs.closeSync(currentFd);
  }
}

function openChildDirectory(parentFd: number, name: string, expectedIdentity?: string): number {
  if (!name || name === "." || name === ".." || name.includes(path.sep)) {
    throw new Error("Invalid checkpoint directory component; checkpoint was preserved");
  }
  const fd = fs.openSync(procFdPath(parentFd, name), directoryOpenFlags());
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isDirectory() || (expectedIdentity && directoryIdentity(stat) !== expectedIdentity)) {
      throw new Error(`Checkpoint directory '${name}' changed since planning; checkpoint was preserved`);
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function openSnapshotParent(
  snapshotsFd: number,
  relativePath: string,
  expectedIdentity: string,
): { parentFd: number; name: string; ownsParentFd: boolean } {
  if (!relativePath || path.isAbsolute(relativePath)) throw new Error("Invalid checkpoint snapshot path; checkpoint was preserved");
  const components = relativePath.split(path.sep);
  if (components.some(component => !component || component === "." || component === ".." || component.includes(path.sep))) {
    throw new Error("Invalid checkpoint snapshot path; checkpoint was preserved");
  }

  let parentFd = snapshotsFd;
  let ownedParentFd: number | undefined;
  try {
    for (const component of components.slice(0, -1)) {
      const nextFd = openChildDirectory(parentFd, component);
      if (ownedParentFd !== undefined) fs.closeSync(ownedParentFd);
      ownedParentFd = nextFd;
      parentFd = nextFd;
    }
    const name = components[components.length - 1];
    const stat = fs.lstatSync(procFdPath(parentFd, name));
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) || fileObjectIdentity(stat) !== expectedIdentity) {
      throw new Error("Checkpoint snapshot changed since planning; checkpoint was preserved");
    }
    const result = { parentFd, name, ownsParentFd: parentFd !== snapshotsFd };
    ownedParentFd = undefined;
    return result;
  } finally {
    if (ownedParentFd !== undefined) fs.closeSync(ownedParentFd);
  }
}

function removeConfinedTreeAt(parentFd: number, name: string, expectedIdentity?: string): void {
  const target = procFdPath(parentFd, name);
  const stat = fs.lstatSync(target);
  if (expectedIdentity && fileObjectIdentity(stat) !== expectedIdentity) {
    throw new Error("Checkpoint snapshot changed before deletion; snapshot was preserved");
  }
  if (stat.isSymbolicLink()) {
    // Removing a link from the already-confined directory never follows its target.
    fs.unlinkSync(target);
    return;
  }
  if (stat.isFile()) {
    fs.unlinkSync(target);
    return;
  }
  if (!stat.isDirectory()) throw new Error("Unsupported checkpoint snapshot entry; snapshot was preserved");

  const childFd = openChildDirectory(parentFd, name, directoryIdentity(stat));
  try {
    for (const child of fs.readdirSync(procFdPath(childFd))) removeConfinedTreeAt(childFd, child);
  } finally {
    fs.closeSync(childFd);
  }
  // This is relative to the pinned parent descriptor. A swapped symlink is not followed.
  fs.rmdirSync(target);
}

function deleteCheckpointConfined(item: RetentionItem): void {
  const stateRootIdentity = item.checkpointStateRootIdentity;
  const checkpointsRootIdentity = item.checkpointRootIdentity;
  const partitionIdentity = item.checkpointPartitionIdentity;
  if (!stateRootIdentity || !checkpointsRootIdentity || !partitionIdentity || !item.primaryIdentity) {
    throw new Error("Checkpoint plan is missing directory identity evidence; checkpoint was preserved");
  }

  const partitionPath = path.dirname(item.primaryFile);
  const checkpointsPath = path.dirname(partitionPath);
  const stateRootPath = path.dirname(checkpointsPath);
  let stateFd: number | undefined;
  let checkpointsFd: number | undefined;
  let partitionFd: number | undefined;
  let snapshotsFd: number | undefined;
  let snapshotParentFd: number | undefined;
  try {
    stateFd = openDirectoryNoFollow(stateRootPath, stateRootIdentity);
    checkpointsFd = openChildDirectory(stateFd, path.basename(checkpointsPath), checkpointsRootIdentity);
    partitionFd = openChildDirectory(checkpointsFd, path.basename(partitionPath), partitionIdentity);

    const recordName = path.basename(item.primaryFile);
    const recordPath = procFdPath(partitionFd, recordName);
    const recordStat = fs.lstatSync(recordPath);
    if (!recordStat.isFile() || recordStat.isSymbolicLink() || statIdentity(recordStat) !== item.primaryIdentity) {
      throw new Error("Checkpoint record changed since planning; checkpoint was preserved");
    }

    if (item.checkpointSnapshotRelativePath) {
      if (!item.checkpointSnapshotsIdentity || !item.checkpointSnapshotIdentity) {
        throw new Error("Checkpoint plan is missing snapshot identity evidence; checkpoint was preserved");
      }
      snapshotsFd = openChildDirectory(partitionFd, "snapshots", item.checkpointSnapshotsIdentity);
      const openedSnapshot = openSnapshotParent(snapshotsFd, item.checkpointSnapshotRelativePath, item.checkpointSnapshotIdentity);
      if (openedSnapshot.ownsParentFd) snapshotParentFd = openedSnapshot.parentFd;

      // Remove the record only after every parent and the target snapshot have been pinned and checked.
      fs.unlinkSync(recordPath);
      removeConfinedTreeAt(openedSnapshot.parentFd, openedSnapshot.name, item.checkpointSnapshotIdentity);
    } else {
      fs.unlinkSync(recordPath);
    }
  } finally {
    if (snapshotParentFd !== undefined) fs.closeSync(snapshotParentFd);
    if (snapshotsFd !== undefined) fs.closeSync(snapshotsFd);
    if (partitionFd !== undefined) fs.closeSync(partitionFd);
    if (checkpointsFd !== undefined) fs.closeSync(checkpointsFd);
    if (stateFd !== undefined) fs.closeSync(stateFd);
  }
}

function validateCheckpointConfined(item: RetentionItem): void {
  const stateRootIdentity = item.checkpointStateRootIdentity;
  const checkpointsRootIdentity = item.checkpointRootIdentity;
  const partitionIdentity = item.checkpointPartitionIdentity;
  if (!stateRootIdentity || !checkpointsRootIdentity || !partitionIdentity || !item.primaryIdentity) {
    throw new Error("Checkpoint plan is missing directory identity evidence; checkpoint was preserved");
  }

  const partitionPath = path.dirname(item.primaryFile);
  const checkpointsPath = path.dirname(partitionPath);
  const stateRootPath = path.dirname(checkpointsPath);
  let stateFd: number | undefined;
  let checkpointsFd: number | undefined;
  let partitionFd: number | undefined;
  let snapshotsFd: number | undefined;
  let snapshotParentFd: number | undefined;
  try {
    stateFd = openDirectoryNoFollow(stateRootPath, stateRootIdentity);
    checkpointsFd = openChildDirectory(stateFd, path.basename(checkpointsPath), checkpointsRootIdentity);
    partitionFd = openChildDirectory(checkpointsFd, path.basename(partitionPath), partitionIdentity);

    const recordPath = procFdPath(partitionFd, path.basename(item.primaryFile));
    const recordStat = fs.lstatSync(recordPath);
    if (!recordStat.isFile() || recordStat.isSymbolicLink() || statIdentity(recordStat) !== item.primaryIdentity) {
      throw new Error("Checkpoint record changed since planning; checkpoint was preserved");
    }

    if (item.checkpointSnapshotRelativePath) {
      if (!item.checkpointSnapshotsIdentity || !item.checkpointSnapshotIdentity) {
        throw new Error("Checkpoint plan is missing snapshot identity evidence; checkpoint was preserved");
      }
      snapshotsFd = openChildDirectory(partitionFd, "snapshots", item.checkpointSnapshotsIdentity);
      const openedSnapshot = openSnapshotParent(snapshotsFd, item.checkpointSnapshotRelativePath, item.checkpointSnapshotIdentity);
      if (openedSnapshot.ownsParentFd) snapshotParentFd = openedSnapshot.parentFd;
    }
  } finally {
    if (snapshotParentFd !== undefined) fs.closeSync(snapshotParentFd);
    if (snapshotsFd !== undefined) fs.closeSync(snapshotsFd);
    if (partitionFd !== undefined) fs.closeSync(partitionFd);
    if (checkpointsFd !== undefined) fs.closeSync(checkpointsFd);
    if (stateFd !== undefined) fs.closeSync(stateFd);
  }
}

function checkpointRefTarget(workspace: string, ref: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    return execFileSync("git", ["show-ref", "--hash", "--verify", ref], {
      cwd: workspace,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (error: any) {
    if (error?.status === 1) return undefined;
    throw error;
  }
}

function deleteCheckpointRef(workspace: string, id: string): string | undefined {
  const ref = `refs/nexus/checkpoints/${id}`;
  const env = envWithoutConfiguredHooks(workspace, ["reference-transaction"]);
  const target = checkpointRefTarget(workspace, ref, env);
  if (!target) return undefined;

  try {
    // The expected old object prevents deleting a ref changed after the read above.
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "update-ref", "-d", ref, target], {
      cwd: workspace, env, stdio: "ignore",
    });
  } catch (error) {
    // A concurrent collector may have removed the same ref after our presence check.
    // Treat that as complete only after Git confirms the ref is absent.
    if (checkpointRefTarget(workspace, ref, env)) throw error;
  }
  return target;
}

function restoreCheckpointRef(workspace: string, id: string, target: string): void {
  const ref = `refs/nexus/checkpoints/${id}`;
  const env = envWithoutConfiguredHooks(workspace, ["reference-transaction"]);
  // The all-zero old value makes restoration create-only; never overwrite a concurrent ref.
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "update-ref", ref, target, "0".repeat(target.length)], {
    cwd: workspace, env, stdio: "ignore",
  });
}

function executeRetentionLocked(plan: RetentionPlan, options: { dryRun?: boolean; timeBudgetMs?: number; deadline?: number }): GcExecutionResult {
  const startTime = Date.now();
  const dryRun = Boolean(options.dryRun);
  const deadline = options.deadline !== undefined
    ? options.deadline
    : (options.timeBudgetMs !== undefined ? startTime + options.timeBudgetMs : undefined);

  let deletedCount = 0;
  let deletedBytes = 0;
  const deletedItems: RetentionItem[] = [];
  const errors: Array<{ path: string; error: string }> = (plan.protectionUnknownItems ?? []).map(item => ({
    path: item.primaryFile,
    error: "Protection metadata could not be read; record was preserved",
  }));
  let timedOut = Boolean(plan.timedOut);

  const byKind: Record<RetentionItemKind, { count: number; bytes: number }> = {
    task: { count: 0, bytes: 0 },
    session: { count: 0, bytes: 0 },
    checkpoint: { count: 0, bytes: 0 },
    flight: { count: 0, bytes: 0 },
  };

  const sessionsRemoved: string[] = [];

  for (const item of plan.reclaimableItems) {
    if (deadline && Date.now() >= deadline) {
      timedOut = true;
      break;
    }

    if (dryRun) {
      deletedCount++;
      deletedBytes += item.sizeBytes;
      deletedItems.push(item);
      byKind[item.kind].count++;
      byKind[item.kind].bytes += item.sizeBytes;
      continue;
    }

    if (item.kind === "task" || item.kind === "session" || item.kind === "flight") {
      const identities = item.fileIdentities;
      if (!identities || Object.entries(identities).some(([file, identity]) => fileIdentity(file) !== identity)) {
        errors.push({ path: item.primaryFile, error: "Record changed since planning; collection skipped" });
        continue;
      }
    }

    if (item.kind === "checkpoint") {
      try {
        // Reject stale/replaced records before removing their associated Git refs.
        // deleteCheckpointConfined repeats the identity checks immediately before cleanup.
        validateCheckpointConfined(item);
      } catch (err: any) {
        errors.push({ path: item.primaryFile, error: err?.message || String(err) });
        continue;
      }

      let deletedRefTarget: string | undefined;
      if (item.gitRef) {
        if (!item.workspace) {
          errors.push({ path: item.primaryFile, error: "Checkpoint ref workspace is missing; checkpoint was preserved" });
          continue;
        }
        try {
          deletedRefTarget = deleteCheckpointRef(item.workspace, item.id);
        } catch (err: any) {
          errors.push({ path: item.primaryFile, error: err?.message || String(err) });
          continue;
        }
      }

      try {
        deleteCheckpointConfined(item);
      } catch (err: any) {
        let error = err?.message || String(err);
        if (deletedRefTarget && item.workspace) {
          try {
            fs.lstatSync(item.primaryFile);
            restoreCheckpointRef(item.workspace, item.id, deletedRefTarget);
          } catch (restoreError: any) {
            if (restoreError?.code !== "ENOENT") {
              error += `; checkpoint ref restoration failed: ${restoreError?.message || String(restoreError)}`;
            }
          }
        }
        errors.push({ path: item.primaryFile, error });
        continue;
      }

      deletedCount++;
      deletedBytes += item.sizeBytes;
      deletedItems.push(item);
      byKind[item.kind].count++;
      byKind[item.kind].bytes += item.sizeBytes;
      continue;
    }

    let success = true;
    const durableTaskRecord = item.kind === "task" || item.kind === "session";

    // For schema-2 task/session records, companion logs are part of the
    // committed record. Ensure the primary directory is syncable before any
    // mutation, including when the plan is collecting an orphan group.
    if (durableTaskRecord) {
      try {
        fsyncDirectoryDurably(path.dirname(item.primaryFile));
      } catch (err: any) {
        errors.push({ path: path.dirname(item.primaryFile), error: err?.message || String(err) });
        continue;
      }
    }

    // Delete primary file
    try {
      if (fs.existsSync(item.primaryFile)) {
        fs.unlinkSync(item.primaryFile);
      }
    } catch (err: any) {
      success = false;
      errors.push({ path: item.primaryFile, error: err?.message || String(err) });
    }

    // Make primary removal durable before removing its associated files. If
    // syncing fails, preserve the companions so a surviving primary stays
    // readable and retryable after recovery.
    if (success && durableTaskRecord) {
      try {
        fsyncDirectoryDurably(path.dirname(item.primaryFile));
      } catch (err: any) {
        success = false;
        errors.push({ path: path.dirname(item.primaryFile), error: err?.message || String(err) });
      }
    }

    // A failed primary removal must never leave a live envelope without its log.
    if (!success) continue;

    // Delete associated files (history, snapshots)
    for (const assoc of item.associatedFiles) {
      try {
        if (fs.existsSync(assoc)) {
          const s = safeStat(assoc);
          if (s && s.isDirectory()) {
            fs.rmSync(assoc, { recursive: true, force: true });
          } else {
            fs.unlinkSync(assoc);
          }
        }
      } catch (err: any) {
        success = false;
        errors.push({ path: assoc, error: err?.message || String(err) });
      }
    }

    if (success && durableTaskRecord && item.associatedFiles.length > 0) {
      const directories = new Set(item.associatedFiles.map(file => path.dirname(file)));
      for (const directory of directories) {
        try {
          fsyncDirectoryDurably(directory);
        } catch (err: any) {
          success = false;
          errors.push({ path: directory, error: err?.message || String(err) });
        }
      }
    }

    if (success) {
      if (item.kind === "session") {
        sessionsRemoved.push(path.basename(item.primaryFile).replace(/\.json$/, ""));
      }

      deletedCount++;
      deletedBytes += item.sizeBytes;
      deletedItems.push(item);
      byKind[item.kind].count++;
      byKind[item.kind].bytes += item.sizeBytes;
    }
  }

  // If sessions were removed and not a dry run, reconcile session index
  if (!dryRun && sessionsRemoved.length > 0) {
    try {
      const sampleItem = plan.reclaimableItems.find((i) => i.kind === "session");
      if (sampleItem) {
        const sessionsDir = path.dirname(sampleItem.primaryFile);
        const indexPath = path.join(sessionsDir, "index.json");
        if (fs.existsSync(indexPath)) {
          const raw = JSON.parse(fs.readFileSync(indexPath, "utf8"));
          if (raw && raw.version === 1 && raw.sessions) {
            for (const id of sessionsRemoved) {
              const cleanId = id.replace(/\.json$/, "");
              delete raw.sessions[cleanId];
              delete raw.sessions[id];
            }
            raw.updatedAt = new Date().toISOString();
            writePrivateFile(indexPath, JSON.stringify(raw, null, 2));
          }
        }
      }
    } catch {}
  }

  return {
    dryRun,
    scannedCount: plan.totalScannedCount,
    scannedBytes: plan.totalScannedBytes,
    deletedCount,
    deletedBytes,
    deletedItems,
    byKind,
    errors,
    timedOut,
    durationMs: Date.now() - startTime,
  };
}

/**
 * Execute retention GC directly from policy options (REQ-PER-102, DEC-11).
 */
export function runRetentionGc(options: RetentionPolicyOptions = {}): GcExecutionResult {
  const startTime = Date.now();
  const deadline = options.deadline !== undefined
    ? options.deadline
    : (options.timeBudgetMs !== undefined ? startTime + options.timeBudgetMs : undefined);
  const plan = planRetention({ ...options, deadline });
  const remainingBudgetMs = deadline !== undefined ? Math.max(0, deadline - Date.now()) : options.timeBudgetMs;
  const result = executeRetention(plan, { dryRun: options.dryRun, deadline, timeBudgetMs: remainingBudgetMs });
  result.durationMs = Date.now() - startTime;
  return result;
}

/** Why a run did not finish everything it set out to do: skipped or failed items, or an exhausted time budget. */
export function gcIncompleteReasons(result: Pick<GcExecutionResult, "errors" | "timedOut">): string[] {
  const reasons = result.errors.map((entry) => `${entry.path}: ${entry.error}`);
  if (result.timedOut) reasons.push("the time budget ran out before every record was considered");
  return reasons;
}

export function getGcState(home: string = os.homedir()): GcState {
  const stateFile = path.join(home, ".nexus", "gc_state.json");
  if (fs.existsSync(stateFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (raw && raw.version === 1) {
        // Only a literal `true` acknowledges: "false", objects and numbers are truthy but are not a deliberate opt-in.
        const state: GcState = { version: 1, acknowledged: raw.acknowledged === true };
        if (typeof raw.acknowledgedAt === "string") state.acknowledgedAt = raw.acknowledgedAt;
        if (typeof raw.lastRunAt === "string") state.lastRunAt = raw.lastRunAt;
        if (raw.lastRunSummary && typeof raw.lastRunSummary === "object" && !Array.isArray(raw.lastRunSummary)) state.lastRunSummary = raw.lastRunSummary;
        return state;
      }
    } catch {}
  }
  return { version: 1, acknowledged: false };
}

export function setGcState(state: GcState, home: string = os.homedir()): void {
  const stateFile = path.join(home, ".nexus", "gc_state.json");
  ensurePrivateDir(path.dirname(stateFile));
  writePrivateFile(stateFile, JSON.stringify(state, null, 2));
}

export function acknowledgeDailyGc(home: string = os.homedir()): GcState {
  const state = getGcState(home);
  state.acknowledged = true;
  state.acknowledgedAt = new Date().toISOString();
  setGcState(state, home);
  return state;
}

/**
 * Background daily GC runner with first-run acknowledgement check (REQ-PER-102, DEC-11).
 */
export async function maybeRunDailyGc(options: { home?: string; stateDir?: string; force?: boolean; timeBudgetMs?: number; deadline?: number; currentSessionId?: string } = {}): Promise<{
  status: "ran" | "already_ran_today" | "disabled" | "needs_acknowledgement";
  summary?: GcExecutionResult;
  notice?: string;
}> {
  if (process.env.NEXUS_GC === "off" || process.env.NEXUS_GC === "0") {
    return { status: "disabled" };
  }

  const home = options.home || os.homedir();
  const stateDir = resolveStateRoot(options);
  const gcState = getGcState(home);

  if (process.env.NEXUS_GC === "auto" && !gcState.acknowledged) {
    gcState.acknowledged = true;
    gcState.acknowledgedAt = new Date().toISOString();
    setGcState(gcState, home);
  }

  if (!gcState.acknowledged) {
    // Every launch would otherwise walk the store (up to the whole budget on a large one) just to repeat the same
    // notice: estimate and show it once a day. The time lives in its own marker so gc_state.json stays untouched.
    const noticeMarker = path.join(home, ".nexus", "gc_notice_at");
    try {
      if (Date.now() - fs.statSync(noticeMarker).mtimeMs < 24 * 60 * 60 * 1000) return { status: "needs_acknowledgement" };
    } catch {}
    // The estimate spends the same budget as a run: an expired or short deadline does less work and says so.
    const estimateDeadline = options.deadline !== undefined ? options.deadline : Date.now() + (options.timeBudgetMs ?? DEFAULT_AUTO_GC_TIME_BUDGET_MS);
    const dryRunPlan = planRetention({ home, stateDir, dryRun: true, deadline: estimateDeadline, currentSessionId: options.currentSessionId });
    const mbReclaimable = (dryRunPlan.reclaimableBytes / (1024 * 1024)).toFixed(1);
    const estimate = dryRunPlan.timedOut
      ? `at least ${dryRunPlan.reclaimableCount} items / ${mbReclaimable} MB reclaimable so far (the estimate is incomplete: its time budget ran out)`
      : `${dryRunPlan.reclaimableCount} items / ${mbReclaimable} MB reclaimable`;
    const notice = `Nexus retention: automatic daily GC keeps state for 90 days or up to 2 GB (${estimate}). Run 'nexus gc --ack' or set NEXUS_GC=auto to enable automatic background cleanup.`;
    try { ensurePrivateDir(path.dirname(noticeMarker)); writePrivateFile(noticeMarker, new Date().toISOString()); } catch {}
    return { status: "needs_acknowledgement", notice };
  }

  if (!options.force && gcState.lastRunAt) {
    const elapsedMs = Date.now() - new Date(gcState.lastRunAt).getTime();
    if (elapsedMs < 24 * 60 * 60 * 1000) {
      return { status: "already_ran_today" };
    }
  }

  const budgetMs = options.timeBudgetMs ?? DEFAULT_AUTO_GC_TIME_BUDGET_MS;
  const deadline = options.deadline !== undefined ? options.deadline : (Date.now() + budgetMs);

  // Run bounded GC (2 s default budget).
  // The stated 2s time budget bounds the expensive filesystem discovery, planning,
  // and deletion workload in runRetentionGc. Daily GC summary persistence (setGcState)
  // intentionally executes immediately after the bounded run to commit the run timestamp
  // and execution metrics. This prevents repeated GC passes on the same day when a pass
  // reaches its deadline.
  const result = runRetentionGc({
    home,
    stateDir,
    dryRun: false,
    deadline,
    timeBudgetMs: budgetMs,
    currentSessionId: options.currentSessionId,
  });

  gcState.lastRunAt = new Date().toISOString();
  gcState.lastRunSummary = {
    scannedCount: result.scannedCount,
    deletedCount: result.deletedCount,
    deletedBytes: result.deletedBytes,
    durationMs: result.durationMs,
  };
  setGcState(gcState, home);

  return { status: "ran", summary: result };
}

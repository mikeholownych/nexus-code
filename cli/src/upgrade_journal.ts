/**
 * Upgrade Journal, Backups & Crash Recovery Engine (REQ-REL-116, ACC-UPG-09, ACC-UPG-11)
 *
 * Maintains a persistent transaction journal outside the version directory being replaced:
 * - Records stages: idle -> preparing -> downloading -> staged -> switching -> switched -> verified -> complete
 * - Automatic and explicit idempotent crash recovery (restoring previous symlink or completing verified transition)
 * - Safe pre-migration configuration and state backups with 0600 file / 0700 dir permissions
 * - Clean credential preservation without exposing secrets in journal files
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { acquireFileGuard, releaseFileGuard, type FileGuard, type FileLockProvider } from "./core/file_guard.js";
import { withStateStoreGuard, STATE_RESTORE_PENDING_FILE, STATE_STORE_GUARD_FILE } from "./core/state_store_guard.js";
import { restoreFromSources, stateRoot } from "./core/state_restore.js";
import { verifyInstalledRuntime } from "./upgrade_health.js";

export type JournalState =
  | "idle"
  | "preparing"
  | "downloading"
  | "staged"
  | "switching"
  | "switched"
  | "verified"
  | "complete"
  | "recovery_required"
  | "rolled_back";

export interface UpgradeJournalEntry {
  formatVersion: 1;
  id: string;
  state: JournalState;
  sourceVersion: string;
  sourceInstallDir: string;
  sourceSymlinkTarget: string;
  targetVersion: string;
  targetInstallDir: string;
  stagingDir?: string;
  replacementBackupDir?: string;
  displacedTargetDir?: string;
  prefix: string;
  binPath: string;
  startedAt: string;
  updatedAt: string;
  error?: string;
  configBackupPath?: string;
  stateBackupDir?: string;
}

export interface BackupResult {
  configBackupPath?: string;
  stateBackupDir?: string;
}

export interface BackupProgress {
  filesCopied: number;
  bytesCopied: number;
}

/** One snapshotted file, recorded for diagnostics and future reference-based restores. */
export interface BackupManifestEntry {
  store: "state" | "config";
  path: string;
  bytes: number;
}

export function getJournalPath(prefix: string): string {
  return path.join(prefix, "lib", "nexus", ".upgrade-journal.json");
}

export function readJournal(prefix: string): UpgradeJournalEntry | null {
  const journalPath = getJournalPath(prefix);
  if (!fs.existsSync(journalPath)) return null;
  try {
    if (!fs.lstatSync(journalPath).isFile() || !isSameRealPath(journalPath, prefix)) return null;
    const raw = fs.readFileSync(journalPath, "utf8");
    const data = JSON.parse(raw);
    if (isValidJournal(data, prefix)) {
      return data as UpgradeJournalEntry;
    }
  } catch {}
  return null;
}

function isValidJournal(value: any, prefix: string): value is UpgradeJournalEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const states: JournalState[] = ["idle", "preparing", "downloading", "staged", "switching", "switched", "verified", "complete", "recovery_required", "rolled_back"];
  const root = path.resolve(prefix);
  const libRoot = path.join(root, "lib", "nexus");
  const expectedBin = path.join(root, "bin", "nexus");
  const versionDir = (version: unknown) => typeof version === "string" && /^[v]?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(version)
    ? path.join(libRoot, version)
    : "";
  const sourceDir = versionDir(value.sourceVersion);
  const targetDir = versionDir(value.targetVersion);
  const expectedPath = (actual: unknown, expected: string) => typeof actual === "string" && expected !== "" && path.resolve(actual) === expected;
  const isoDate = (date: unknown) => typeof date === "string" && Number.isFinite(Date.parse(date));

  if (value.formatVersion !== 1 || typeof value.id !== "string" || value.id.length < 1 || value.id.length > 128 ||
      !states.includes(value.state) || !sourceDir || !targetDir ||
      !expectedPath(value.prefix, root) || !expectedPath(value.sourceInstallDir, sourceDir) ||
      !expectedPath(value.targetInstallDir, targetDir) || !expectedPath(value.sourceSymlinkTarget, path.join(sourceDir, "bin", "nexus")) ||
      !expectedPath(value.binPath, expectedBin) || !isoDate(value.startedAt) || !isoDate(value.updatedAt)) return false;

  if (!/^[A-Za-z0-9._-]+$/.test(value.id)) return false;
  for (const [field, name] of [["replacementBackupDir", `.rollback-${value.id}`], ["displacedTargetDir", `.failed-${value.id}`]]) {
    if (value[field] !== undefined && !expectedPath(value[field], path.join(libRoot, name))) return false;
  }
  if (sourceDir === targetDir && !value.replacementBackupDir) return false;
  if (value.stagingDir !== undefined) {
    if (typeof value.stagingDir !== "string" || path.dirname(path.resolve(value.stagingDir)) !== libRoot ||
        !/^\.tmp-upgrade-[A-Za-z0-9._-]{1,128}$/.test(path.basename(value.stagingDir))) return false;
  }
  if (value.configBackupPath !== undefined) {
    const backups = path.join(process.env.HOME || "", ".config", "nexus", "backups");
    if (typeof value.configBackupPath !== "string" || path.dirname(path.resolve(value.configBackupPath)) !== backups ||
        !/^config\.env\.bak\.[A-Za-z0-9T_.-]+$/.test(path.basename(value.configBackupPath))) return false;
  }
  if (value.stateBackupDir !== undefined) {
    const backups = path.join(stateRoot(process.env.HOME || ""), "backups");
    if (typeof value.stateBackupDir !== "string" || path.dirname(path.resolve(value.stateBackupDir)) !== backups ||
        !/^state-backup-[A-Za-z0-9T_.-]+$/.test(path.basename(value.stateBackupDir))) return false;
  }
  return true;
}

export function writeJournal(prefix: string, entry: UpgradeJournalEntry): void {
  const journalPath = getJournalPath(prefix);
  const dir = path.dirname(journalPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${journalPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(entry, null, 2), { mode: 0o600 });
  const fd = fs.openSync(tmp, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, journalPath);
  syncDirectory(dir);
}

export function clearJournal(prefix: string): void {
  const journalPath = getJournalPath(prefix);
  if (fs.existsSync(journalPath)) {
    try {
      fs.unlinkSync(journalPath);
    } catch {}
  }
}

/**
 * Creates pre-migration backups of configuration and durable state.
 * Files are created with strict 0600 permissions in 0700 directories.
 */
export function createPreMigrationBackup(
  homeDir: string = process.env.HOME || "",
  onProgress?: (progress: BackupProgress) => void,
): BackupResult {
  const result: BackupResult = {};
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const manifestEntries: BackupManifestEntry[] = [];
  let filesCopied = 0;
  let bytesCopied = 0;
  let lastProgressAt = Date.now();
  let lastReportedFiles = 0;
  let lastReportedBytes = 0;
  const reportProgress = () => {
    const now = Date.now();
    if (now - lastProgressAt >= 5_000 || (filesCopied - lastReportedFiles >= 1_024 && now - lastProgressAt >= 2_000)) {
      onProgress?.({ filesCopied, bytesCopied });
      lastProgressAt = now;
      lastReportedFiles = filesCopied;
      lastReportedBytes = bytesCopied;
    }
  };
  const observer = {
    bytesCopied: (bytes: number) => {
      bytesCopied += bytes;
      reportProgress();
    },
    fileCopied: () => {
      filesCopied += 1;
      reportProgress();
    },
  };

  // 1. Config backup
  const configEnv = path.join(homeDir, ".config", "nexus", "config.env");
  if (fs.existsSync(configEnv)) {
    if (!fs.lstatSync(configEnv).isFile() || !isSameRealPath(configEnv, homeDir)) throw new Error("Configuration backup source is redirected");
    const backupDir = path.join(homeDir, ".config", "nexus", "backups");
    const backupDirExisted = fs.existsSync(backupDir);
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    if (!isSameRealPath(backupDir, homeDir)) throw new Error("Configuration backup directory is redirected");
    if (!backupDirExisted) syncDirectory(path.dirname(backupDir));
    const backupFile = path.join(backupDir, `config.env.bak.${timestamp}`);
    const bytes = copyPrivateFileDurably(configEnv, backupFile, true, observer.bytesCopied, homeDir);
    manifestEntries.push({ store: "config", path: "config.env", bytes });
    observer.fileCopied();
    result.configBackupPath = backupFile;
  }

  // 2. State backup
  const stateDir = path.join(stateRoot(homeDir),);
  if (fs.existsSync(stateDir)) {
    const stateAnchor = stateAnchorFor(stateDir, homeDir);
    if (fs.lstatSync(stateDir).isSymbolicLink() || !isSameRealPath(stateDir, stateAnchor)) throw new Error("State root is redirected");
    const stateBackupsDir = path.join(stateDir, "backups");
    const stateBackupsDirExisted = fs.existsSync(stateBackupsDir);
    fs.mkdirSync(stateBackupsDir, { recursive: true, mode: 0o700 });
    if (!isSameRealPath(stateBackupsDir, stateAnchor)) throw new Error("State backup directory is redirected");
    if (!stateBackupsDirExisted) syncDirectory(stateDir);
    const backupDest = path.join(stateBackupsDir, `state-backup-${timestamp}`);
    // Each timestamped backup is a single immutable attempt. Never merge into
    // an existing directory left by a collision or interrupted prior attempt.
    fs.mkdirSync(backupDest, { mode: 0o700 });
    syncDirectory(stateBackupsDir);

    // Snapshot all durable state, not just its index. Backup directories are
    // excluded to avoid recursion; symbolic links are refused rather than read.
    const stateExcludes = new Set(["backups", "restore-control", STATE_RESTORE_PENDING_FILE]);
    withDurableStoreGuards(homeDir, () => copyPrivateTree(stateDir, path.join(backupDest, "state"), stateExcludes, observer, manifestEntries, "state", "", stateAnchor, stateAnchor));
    const configDir = path.join(homeDir, ".config", "nexus");
    if (fs.existsSync(configDir)) {
      copyPrivateTree(configDir, path.join(backupDest, "config"), new Set(["backups", STATE_RESTORE_PENDING_FILE]), observer, manifestEntries, "config", "", homeDir, stateAnchor);
    }
    const metadataPath = path.join(backupDest, "backup.json");
    const metadataFd = fs.openSync(metadataPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      const manifest = {
        formatVersion: 1,
        kind: "nexus-state-config",
        createdAt: new Date().toISOString(),
        files: filesCopied,
        bytes: bytesCopied,
        copyMode: "clone-or-durable-copy",
        entries: manifestEntries,
      };
      fs.writeFileSync(metadataFd, JSON.stringify(manifest));
      fs.fchmodSync(metadataFd, 0o600);
      fs.fsyncSync(metadataFd);
    } finally { fs.closeSync(metadataFd); }
    syncDirectory(backupDest);

    result.stateBackupDir = backupDest;
  }

  if (filesCopied > lastReportedFiles || bytesCopied > lastReportedBytes) onProgress?.({ filesCopied, bytesCopied });

  return result;
}

/**
 * Restores configuration from a previous backup file.
 */
export function restoreConfigBackup(backupPath: string, homeDir: string = process.env.HOME || "", onError?: (error: unknown) => void): boolean {
  try {
    const resolved = path.resolve(backupPath);
    const stateDir = stateRoot(homeDir);
    const stateAnchor = stateAnchorFor(stateDir, homeDir);
    const backupAnchor = !path.relative(path.resolve(homeDir), resolved).startsWith("..") ? homeDir : stateAnchor;
    if (fs.lstatSync(resolved).isSymbolicLink() || !isSameRealPath(resolved, backupAnchor)) return false;
    const canonicalBackup = fs.realpathSync(resolved);
    const configRoot = path.join(homeDir, ".config", "nexus");
    if (fs.lstatSync(resolved).isDirectory()) {
      if (path.dirname(resolved) !== path.join(stateDir, "backups") || !/^state-backup-[A-Za-z0-9T_.-]+$/.test(path.basename(resolved))) return false;
      const metadata = JSON.parse(fs.readFileSync(path.join(resolved, "backup.json"), "utf8"));
      if (metadata.formatVersion !== 1 || metadata.kind !== "nexus-state-config") return false;
      // Validate the entire source tree before touching live configuration/state.
      validatePrivateTree(resolved, backupAnchor);
      const state = path.join(canonicalBackup, "state");
      const config = path.join(canonicalBackup, "config");
      const sources = [];
      if (fs.existsSync(state)) sources.push({ store: "state" as const, source: state, mode: "tree" as const });
      if (fs.existsSync(config)) sources.push({ store: "config" as const, source: config, mode: "tree" as const });
      return sources.length > 0 && restoreFromSources(homeDir, sources, onError);
    }
    // Legacy plain config backups are recognized by their canonical location
    // and name. Archives and arbitrary files must never become config.env.
    if (path.dirname(resolved) !== path.join(configRoot, "backups") || !/^config\.env\.bak\.[A-Za-z0-9T_.-]+$/.test(path.basename(resolved)) || !fs.lstatSync(resolved).isFile()) return false;
    return restoreFromSources(homeDir, [{ store:"config", source:canonicalBackup, mode:"file" }], onError);
  } catch (error) {
    try { onError?.(error); } catch {}
    return false;
  }
}
/** Keep permanent guard inodes even when rolling back to a backup without that store. */
/** New clients serialize task/session multi-file snapshots in a fixed lock order. */
function withDurableStoreGuards<T>(homeDir: string, callback: () => T): T {
  const stateDir = stateRoot(homeDir);
  const stateAnchor = stateAnchorFor(stateDir, homeDir);
  const tasks = path.join(stateDir, "tasks");
  const sessions = path.join(stateDir, "sessions");
  for (const directory of [tasks, sessions]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!isSameRealPath(directory, stateAnchor)) throw new Error("State store is redirected");
  }
  return withStateStoreGuard(tasks, () => withStateStoreGuard(sessions, callback));
}

function validatePrivateTree(source: string, anchor = source): void {
  if (!isSameRealPath(source, anchor)) throw new Error("Backup path is redirected");
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error("Backup contains unsupported files");
  if (stat.isDirectory()) for (const name of fs.readdirSync(source)) validatePrivateTree(path.join(source, name), anchor);
}
function copyPrivateTree(
  source: string,
  destination: string,
  excluded = new Set<string>(),
  observer?: { bytesCopied: (bytes: number) => void; fileCopied: () => void },
  entries?: BackupManifestEntry[],
  store: BackupManifestEntry["store"] = "state",
  relative = "",
  sourceAnchor = source,
  destAnchor = destination,
): void {
  validatePrivateTreeExcept(source, excluded, sourceAnchor);
  const existed = fs.existsSync(destination);
  fs.mkdirSync(destination, { recursive:true, mode:0o700 });
  if (!isSameRealPath(destination, destAnchor)) throw new Error("Backup destination is redirected");
  if (!existed) syncDirectory(path.dirname(destination));
  fs.chmodSync(destination, 0o700);
  for (const entry of fs.readdirSync(source, { withFileTypes:true })) {
    if (excluded.has(entry.name) || entry.name === STATE_STORE_GUARD_FILE || entry.name === STATE_RESTORE_PENDING_FILE) continue;
    const from = path.join(source, entry.name), to = path.join(destination, entry.name);
    const itemPath = relative ? `${relative}/${entry.name}` : entry.name;
    // Carry the exclusions down: a nested backups/ directory must never be
    // snapshotted into the rollback payload and copied on every upgrade.
    if (entry.isDirectory()) copyPrivateTree(from, to, excluded, observer, entries, store, itemPath, sourceAnchor, destAnchor);
    else {
      const bytes = copyPrivateFileDurably(from, to, false, observer?.bytesCopied, sourceAnchor);
      observer?.fileCopied();
      entries?.push({ store, path: itemPath, bytes });
    }
  }
  // File contents are fsynced individually. Batch directory-entry durability
  // once per directory instead of forcing a journal commit for every file.
  syncDirectory(destination);
}

/** A backup is not returned to the journal until its bytes and directory entry are durable. */
function copyPrivateFileDurably(
  source: string,
  destination: string,
  syncParentOnSuccess = true,
  onBytesCopied?: (bytes: number) => void,
  sourceAnchor?: string,
): number {
  const sourcePath = path.resolve(source);
  if (fs.lstatSync(sourcePath).isSymbolicLink() || (sourceAnchor ? !isSameRealPath(sourcePath, sourceAnchor) : fs.realpathSync(sourcePath) !== path.join(fs.realpathSync(path.dirname(sourcePath)), path.basename(sourcePath)))) throw new Error("Backup source is redirected");
  const sourceFd = fs.openSync(sourcePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  let destinationFd: number | undefined;
  let destinationCreated = false;
  try {
    const opened = fs.fstatSync(sourceFd);
    const current = fs.lstatSync(sourcePath);
    if (!opened.isFile() || current.isSymbolicLink() || opened.dev !== current.dev || opened.ino !== current.ino) {
      throw new Error("Backup source changed while opening");
    }

    // Prefer a copy-on-write clone: on APFS/btrfs/XFS this is a metadata-only
    // operation, so a large state tree no longer means gigabytes of writes and
    // per-chunk JavaScript loops. Node falls back to a real copy when the
    // filesystem cannot clone, so FICLONE_FORCE is deliberately not used.
    const cloneFlag = (fs.constants.COPYFILE_FICLONE ?? 0) | (fs.constants.COPYFILE_EXCL ?? 0);
    let copiedBytes = 0;
    let cloned = false;
    if (cloneFlag !== (fs.constants.COPYFILE_EXCL ?? 0)) {
      try {
        fs.copyFileSync(sourcePath, destination, cloneFlag);
        destinationCreated = true;
        cloned = true;
        copiedBytes = opened.size;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // EEXIST and every other failure must fail closed; only an unsupported
        // clone falls back to the durable chunked copy below.
        if (!code || !["EINVAL", "ENOSYS", "EOPNOTSUPP", "ENOTSUP", "EXDEV"].includes(code)) throw error;
        // If the platform created the destination before reporting an
        // unsupported clone, remove our own partial entry before retrying.
        // COPYFILE_EXCL means a pre-existing file would have raised EEXIST.
        try { fs.unlinkSync(destination); syncDirectory(path.dirname(destination)); } catch {}
      }
    }

    if (!destinationCreated) {
      destinationFd = fs.openSync(destination, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      destinationCreated = true;
      const buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      while (true) {
        const count = fs.readSync(sourceFd, buffer, 0, buffer.length, position);
        if (count === 0) break;
        let written = 0;
        while (written < count) {
          const chunkWritten = fs.writeSync(destinationFd, buffer, written, count - written);
          written += chunkWritten;
          onBytesCopied?.(chunkWritten);
        }
        position += count;
      }
      copiedBytes = position;
    } else {
      // copyFileSync takes a path, so re-check the source identity after the
      // clone to close the window between the descriptor check and the copy.
      const after = fs.lstatSync(sourcePath);
      if (!after.isFile() || after.isSymbolicLink() || after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size) {
        throw new Error("Backup source changed while cloning");
      }
      destinationFd = fs.openSync(destination, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const copied = fs.fstatSync(destinationFd);
      if (!copied.isFile() || copied.nlink !== 1 || copied.size !== opened.size ||
          (typeof process.getuid === "function" && copied.uid !== process.getuid())) {
        throw new Error("Backup clone did not match its source");
      }
    }

    fs.fchmodSync(destinationFd, 0o600);
    fs.fsyncSync(destinationFd);
    fs.closeSync(destinationFd);
    destinationFd = undefined;
    if (cloned) onBytesCopied?.(copiedBytes);
    if (syncParentOnSuccess) syncDirectory(path.dirname(destination));
    return copiedBytes;
  } catch (error) {
    if (destinationFd !== undefined) try { fs.closeSync(destinationFd); } catch {}
    if (destinationCreated) {
      try { fs.unlinkSync(destination); syncDirectory(path.dirname(destination)); } catch {}
    }
    throw error;
  } finally { fs.closeSync(sourceFd); }
}
function validatePrivateTreeExcept(source: string, excluded: Set<string>, anchor = source): void {
  if (!isSameRealPath(source, anchor) || !fs.lstatSync(source).isDirectory()) throw new Error("State root is redirected");
  for (const entry of fs.readdirSync(source)) if (!excluded.has(entry)) validatePrivateTree(path.join(source, entry), anchor);
}

export interface RecoveryOutcome {
  recovered: boolean;
  action: "rolled_back" | "finalized" | "none" | "cleaned_up" | "manual_intervention" | "upgrade_in_progress";
  details: string;
}

/**
 * Permanent kernel-owned guard that serializes stale-lock reclamation between
 * concurrent processes. The guard is a regular file that is never unlinked or
 * replaced; mutual exclusion comes from an advisory flock held on the open file
 * description for the whole reclaim section. The kernel releases the lock when
 * the last referring descriptor closes, so a reclaimer killed by SIGKILL or a
 * power loss cannot wedge later upgrades, and no recursive takeover of a stale
 * gate directory is ever performed.
 */
export type ReclaimGuard = FileGuard;

/**
 * Acquires the reclaim guard. Returns null on contention (another live
 * reclaimer holds the kernel lock) and throws on any unsupported or failed
 * prerequisite so callers fail closed instead of proceeding unserialized.
 * The lock provider is injectable so tests can demonstrate fail-closed
 * behavior without modifying the host.
 */
export function acquireReclaimGuard(guardPath: string, lock?: FileLockProvider): ReclaimGuard | null {
  return acquireFileGuard(guardPath, { lock, label: "Reclaim guard" });
}

export function releaseReclaimGuard(guard: ReclaimGuard | null): void {
  releaseFileGuard(guard);
}

/** Linux boot identity distinguishes a PID reused after restart from the process that wrote an upgrade lock. */
export function currentUpgradeBootId(): string | undefined {
  try { return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined; }
  catch { return undefined; }
}

/** Old locks without boot metadata retain the previous PID-only behavior. */
export function upgradeLockHolderLive(holder: { pid: number; boot?: unknown }, boot = currentUpgradeBootId()): boolean {
  if (typeof holder.boot === "string" && boot && holder.boot !== boot) return false;
  try { process.kill(holder.pid, 0); return true; }
  catch (error: any) {
    if (error.code === "EPERM") return true;
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

/**
 * Idempotent crash recovery: inspects journal and restores working installation or finalizes transition.
 */
export function recoverUpgrade(prefix: string, options: { forceRollback?: boolean; timeoutMs?: number; lockHeld?: boolean; onStaleLockObserved?: () => void } = {}): RecoveryOutcome {
  const journalPath = getJournalPath(prefix);
  const journal = readJournal(prefix);
  const inactive = journal
    ? ["idle", "complete", "rolled_back"].includes(journal.state) && !options.forceRollback
    : !fs.existsSync(journalPath);
  // Keep read-only startup cheap. An interrupted installer can leave a lock
  // before the first journal write, so recovery must still inspect that owner.
  if (inactive && !fs.existsSync(path.join(prefix, "lib", "nexus", ".upgrade.lock"))) {
    return { recovered:false, action:"none", details:"No interrupted upgrade found in journal." };
  }
  return withUpgradeLock(prefix, () => recoverUpgradeLocked(prefix, options), options);
}

/** Hold the prefix through synchronous launcher inspection, selection and swap. */
export function withUpgradeLock<T>(
  prefix: string,
  run: () => T,
  options: { lockHeld?: boolean; onStaleLockObserved?: () => void } = {},
): T | RecoveryOutcome {
  const lock = path.join(prefix, "lib", "nexus", ".upgrade.lock");
  let owned = false, ownedIno: number | undefined;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const inProgress: RecoveryOutcome = { recovered:false, action:"upgrade_in_progress", details:"An upgrade transaction is currently in progress." };
  const acquire = () => {
    const fd = fs.openSync(lock, "wx", 0o600);
    try {
      ownedIno = fs.fstatSync(fd).ino;
      fs.writeFileSync(fd, JSON.stringify({ pid:process.pid, token, boot:currentUpgradeBootId() }));
      owned = true;
      fs.fsyncSync(fd);
    } catch (err) {
      // A partial record cannot be reclaimed by PID. The descriptor still
      // pins the newly created inode, even if a foreign path replaced it.
      if (ownedIno !== undefined && fs.lstatSync(lock, { throwIfNoEntry:false })?.ino === ownedIno) fs.unlinkSync(lock);
      throw err;
    } finally { fs.closeSync(fd); }
  };
  try {
    if (fs.existsSync(lock)) {
      if (!isRealFile(lock, prefix)) throw new Error("Upgrade lock is redirected");
      const staleStat = fs.lstatSync(lock), staleIno = staleStat.ino;
      const holder = JSON.parse(fs.readFileSync(lock, "utf8"));
      if (!Number.isSafeInteger(holder.pid) || holder.pid < 1) throw new Error("Upgrade lock is invalid");
      if (upgradeLockHolderLive(holder)) {
        if (!options.lockHeld || holder.pid !== process.pid) return inProgress;
        return run();
      } else {
        options.onStaleLockObserved?.();
        const guardPath = `${lock}.guard`;
        let guard = acquireReclaimGuard(guardPath);
        if (!guard) {
          // A live reclaimer holds the kernel guard: give it a moment, then
          // re-check whether it took over the lock before reporting progress.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
          const current = fs.lstatSync(lock, { throwIfNoEntry:false });
          if (!current || current.ino !== staleIno) return inProgress;
          guard = acquireReclaimGuard(guardPath);
          if (!guard) return { recovered:false, action:"upgrade_in_progress", details:`An upgrade transaction is currently in progress (reclaim guard: ${guardPath}).` };
        }
        try {
          const currentStat = fs.lstatSync(lock, { throwIfNoEntry:false });
          if (!currentStat || currentStat.ino !== staleIno) return inProgress;
          try {
            if (JSON.parse(fs.readFileSync(lock, "utf8")).pid !== holder.pid) return inProgress;
          } catch { return inProgress; }
          fs.unlinkSync(lock);
          acquire();
        } finally { releaseReclaimGuard(guard); }
      }
    }
    if (!owned) {
      try { acquire(); } catch (error:any) { if (error.code === "EEXIST") return inProgress; throw error; }
    }
    return run();
  } catch (error:any) { return { recovered:false, action:"manual_intervention", details:error.message }; }
  finally {
    if (owned) try {
      const current = fs.lstatSync(lock, { throwIfNoEntry:false });
      if (current?.ino === ownedIno && JSON.parse(fs.readFileSync(lock, "utf8")).token === token) fs.unlinkSync(lock);
    } catch {}
  }
}
function recoverUpgradeLocked(prefix: string, options: { forceRollback?: boolean; timeoutMs?: number; lockHeld?: boolean } = {}): RecoveryOutcome {
  const journalPath = getJournalPath(prefix);
  const journal = readJournal(prefix);
  const failed = (details: string): RecoveryOutcome => ({ recovered:false, action:"manual_intervention", details });
  if (!journal && fs.existsSync(journalPath)) return failed("Upgrade journal failed schema or path validation; no recovery action was taken.");
  if (!journal || (["idle", "complete", "rolled_back"].includes(journal.state) && !options.forceRollback)) return { recovered:false, action:"none", details:"No interrupted upgrade found in journal." };
  const libRoot = path.join(path.resolve(prefix), "lib", "nexus");
  if (!isRealDirectory(libRoot, prefix) || !isRealDirectory(path.dirname(journal.binPath), prefix)) return failed("Upgrade recovery roots are not real contained directories; no recovery action was taken.");
  for (const directory of [journal.sourceInstallDir, journal.targetInstallDir, journal.replacementBackupDir, journal.displacedTargetDir, journal.stagingDir]) {
    if (directory && fs.existsSync(directory) && !isRealDirectory(directory, prefix)) return failed("A recovery path is not a contained real directory; no recovery action was taken.");
    // lstat also detects dangling symlinks, which existsSync deliberately ignores.
    if (directory) { try { if (fs.lstatSync(directory).isSymbolicLink()) return failed("A recovery path is a symlink; no recovery action was taken."); } catch (error: any) { if (error.code !== "ENOENT") return failed(error.message); } }
  }
  try {
    if (!options.forceRollback && journal.state === "verified" && verifyInstalledRuntime(journal.targetInstallDir, journal.targetVersion, options.timeoutMs).healthy) {
      atomicSymlinkSwap(path.join(journal.targetInstallDir, "bin", "nexus"), journal.binPath);
      journal.state = "complete";
      journal.updatedAt = new Date().toISOString();
      writeJournal(prefix, journal);
      return { recovered:true, action:"finalized", details:`Finalized verified release ${journal.targetVersion}.` };
    }
    // The old package is kept outside disposable staging. The journal records its
    // identity BEFORE the first rename, covering crashes on either side of it.
    const early = ["preparing", "downloading", "staged"].includes(journal.state);
    const sameVersion = journal.sourceInstallDir === journal.targetInstallDir;
    const saved = journal.replacementBackupDir;
    if (saved && fs.existsSync(saved)) {
      if (!verifyInstalledRuntime(saved, sameVersion ? journal.sourceVersion : journal.targetVersion, options.timeoutMs).healthy && sameVersion) throw new Error("Preserved source package failed runtime validation; retained for manual intervention");
      if (fs.existsSync(journal.targetInstallDir)) {
        if (!journal.displacedTargetDir || fs.existsSync(journal.displacedTargetDir)) throw new Error("Cannot displace failed target safely; all packages retained");
        fs.renameSync(journal.targetInstallDir, journal.displacedTargetDir);
        syncDirectory(libRoot);
      }
      fs.renameSync(saved, journal.targetInstallDir);
      syncDirectory(libRoot);
    }
    const health = verifyInstalledRuntime(journal.sourceInstallDir, journal.sourceVersion, options.timeoutMs);
    if (!health.healthy) throw new Error(`source launcher/runtime is unverified: ${health.error}`);
    atomicSymlinkSwap(journal.sourceSymlinkTarget, journal.binPath);
    journal.state = "rolled_back";
    journal.updatedAt = new Date().toISOString();
    delete journal.error;
    writeJournal(prefix, journal);
    // Never delete staging before successful source restoration. Failed packages
    // and the original backup remain available if any step above fails.
    if (journal.stagingDir && fs.existsSync(journal.stagingDir)) fs.rmSync(journal.stagingDir, { recursive:true, force:true });
    return { recovered:true, action:early ? "cleaned_up" : "rolled_back", details:`Restored verified source release ${journal.sourceVersion}.` };
  } catch (error: any) {
    journal.state = "recovery_required";
    journal.error = `Manual intervention required: ${error.message}`;
    journal.updatedAt = new Date().toISOString();
    try { writeJournal(prefix, journal); } catch {}
    return failed(journal.error);
  }
}

/** Flush rename boundaries as well as the journal before reporting success. */
export function syncDirectory(directory: string): void {
  const fd = fs.openSync(directory, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function anchorFor(target: string, root: string): string {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel.startsWith("..") || path.isAbsolute(rel) ? target : root;
}

/** External state roots must be canonical because restore rejects a redirected configured root. */
function stateAnchorFor(stateDir: string, homeDir: string): string {
  const anchor = stateAnchorFor(stateDir, homeDir);
  if (anchor === stateDir) {
    try {
      if (fs.realpathSync(stateDir) !== path.resolve(stateDir)) throw new Error("State root is redirected");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return anchor;
}

export function isSameRealPath(target: string, anchor: string): boolean {
  const resolvedAnchor = path.resolve(anchor);
  const resolvedTarget = path.resolve(target);
  const rel = path.relative(resolvedAnchor, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const realAnchor = fs.realpathSync(resolvedAnchor);
  return fs.realpathSync(resolvedTarget) === (rel ? path.join(realAnchor, rel) : realAnchor);
}

function isRealDirectory(directory: string, anchor?: string): boolean {
  try {
    const absolute = path.resolve(directory);
    const stat = fs.lstatSync(absolute);
    return stat.isDirectory() && !stat.isSymbolicLink() && (anchor ? isSameRealPath(absolute, anchor) : fs.realpathSync(absolute) === absolute);
  } catch {
    return false;
  }
}

function isRealFile(filePath: string, anchor?: string): boolean {
  try {
    const absolute = path.resolve(filePath);
    const stat = fs.lstatSync(absolute);
    return stat.isFile() && !stat.isSymbolicLink() && (anchor ? isSameRealPath(absolute, anchor) : fs.realpathSync(absolute) === absolute);
  } catch {
    return false;
  }
}

function atomicSymlinkSwap(targetFile: string, linkPath: string): void {
  const binDir = path.dirname(linkPath);
  fs.mkdirSync(binDir, { recursive: true });
  const token = `${process.pid}.${Date.now()}.${randomUUID()}`;
  const tmpLink = path.join(binDir, `.nexus-link-recovery.${token}`);
  const displacedLink = `${linkPath}.nexus-recovery-previous`;
  const priorDisplacement = fs.lstatSync(displacedLink, { throwIfNoEntry:false });
  if (priorDisplacement) {
    const current = fs.lstatSync(linkPath, { throwIfNoEntry:false });
    if (!current) {
      // A previous process stopped after moving the launcher aside. Restore it
      // before retrying, including when the displaced entry is a raced regular
      // file that the previous process had not yet inspected. On Linux link(2)
      // creates the symlink exclusively without following it; on BSD/macOS
      // link(2) follows symlinks, so rename the displaced symlink back.
      if (process.platform === "linux") {
        fs.linkSync(displacedLink, linkPath);
        syncDirectory(binDir);
        fs.unlinkSync(displacedLink);
      } else {
        fs.renameSync(displacedLink, linkPath);
      }
      syncDirectory(binDir);
    } else if (current.dev === priorDisplacement.dev && current.ino === priorDisplacement.ino) {
      // A prior process restored the displaced entry by exclusive hard link
      // and stopped before unlinking the backup name. This also covers regular
      // launchers and symlinks whose old target differs from this retry.
      fs.unlinkSync(displacedLink);
      syncDirectory(binDir);
    } else if (priorDisplacement.isSymbolicLink() && current.isSymbolicLink() && fs.readlinkSync(linkPath) === targetFile) {
      // The new launcher was installed and only backup cleanup was interrupted.
      fs.unlinkSync(displacedLink);
      syncDirectory(binDir);
    } else {
      throw new Error("An interrupted launcher recovery needs manual intervention; preserving both entries");
    }
  }
  const launcher = fs.lstatSync(linkPath, { throwIfNoEntry:false });
  if (launcher && !launcher.isSymbolicLink()) throw new Error("Upgrade launcher is not a symbolic link; refusing to replace it");
  try {
    fs.symlinkSync(targetFile, tmpLink);
    if (launcher) {
      // Move the old entry aside, then install the temporary symlink. On Linux,
      // link(2) creates a hard link to the symlink inode without following its
      // target and fails with EEXIST if another entry raced into linkPath. On
      // BSD/macOS, link(2) follows symlinks by default (creating a regular-file
      // hard link or failing when targetFile is absent), so rename tmpLink into
      // place after verifying linkPath is still vacant.
      fs.renameSync(linkPath, displacedLink);
      syncDirectory(binDir);
      const displaced = fs.lstatSync(displacedLink);
      if (!displaced.isSymbolicLink() || displaced.dev !== launcher.dev || displaced.ino !== launcher.ino) {
        if (process.platform === "linux") {
          fs.linkSync(displacedLink, linkPath);
          syncDirectory(binDir);
          fs.unlinkSync(displacedLink);
        } else if (!fs.lstatSync(linkPath, { throwIfNoEntry: false })) {
          fs.renameSync(displacedLink, linkPath);
        }
        syncDirectory(binDir);
        throw new Error("Upgrade launcher changed during recovery; refusing to replace it");
      }
      if (process.platform === "linux") {
        fs.linkSync(tmpLink, linkPath);
        syncDirectory(binDir);
        fs.unlinkSync(tmpLink);
      } else {
        if (fs.lstatSync(linkPath, { throwIfNoEntry: false })) {
          throw new Error("An interrupted launcher recovery needs manual intervention; preserving both entries");
        }
        fs.renameSync(tmpLink, linkPath);
        syncDirectory(binDir);
      }
      fs.unlinkSync(displacedLink);
      syncDirectory(binDir);
    } else if (process.platform === "linux") {
      fs.linkSync(tmpLink, linkPath);
      syncDirectory(binDir);
      fs.unlinkSync(tmpLink);
      syncDirectory(binDir);
    } else {
      if (fs.lstatSync(linkPath, { throwIfNoEntry: false })) {
        throw new Error("Upgrade launcher appeared during recovery; refusing to replace it");
      }
      fs.renameSync(tmpLink, linkPath);
      syncDirectory(binDir);
    }
  } catch (err: any) {
    if (fs.lstatSync(displacedLink, { throwIfNoEntry: false }) && !fs.lstatSync(linkPath, { throwIfNoEntry: false })) {
      try {
        if (process.platform === "linux") {
          fs.linkSync(displacedLink, linkPath);
          syncDirectory(binDir);
          fs.unlinkSync(displacedLink);
        } else {
          fs.renameSync(displacedLink, linkPath);
        }
        syncDirectory(binDir);
      } catch {}
    }
    try {
      fs.unlinkSync(tmpLink);
    } catch {}
    throw err;
  }
}

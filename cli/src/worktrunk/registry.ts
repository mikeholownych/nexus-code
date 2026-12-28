/**
 * The named-worktree registry: `<git-common-dir>/nexus/worktrees.json`.
 *
 * It lives under the common dir (not the working tree) so every linked worktree sees one registry and a checkout
 * cannot ship or alter it. Git's own worktree list is the source of truth for what exists; the registry holds what
 * Nexus knows about it (kind, base, creation time, the previously active branch, and `vars` reserved for per-branch
 * state). Strict shape, 64 KiB cap, symbolic links refused on read and write, atomic replace under a lock.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { acquireFileGuard, releaseFileGuard, type FileGuard } from "../core/file_guard.js";
import { mkdirVerified, readVerified, unlinkVerified, writeExclusiveVerified, SafePathError } from "../safe_fs.js";

export const REGISTRY_LIMIT_BYTES = 64 * 1024;
const MAX_ENTRIES = 500;

export interface RegistryEntry {
  branch: string;
  path: string;
  base: string;
  createdAt: string;
  /** Reserved for per-branch variables (WP-1314). Strings only. */
  vars?: Record<string, string>;
}

/** A passing verification of one exact working state of a branch (head commit and the tree of head plus uncommitted work). */
export interface VerificationRecord {
  branch: string;
  head: string;
  tree: string;
  verifier: string;
  recordedAt: string;
  sandbox_mode?: "dangerously_bypassed";
  approvals_bypassed?: boolean;
  /** The Markdown rules inventory and passing rule checks this receipt covers (rules/check_plan.ts); absent when no rule required a check. */
  rules?: string;
  /** Digest of the composite proof (core/composite_proof.ts), stored beside the registry. Absent on receipts from before it existed. */
  proof?: string;
  /**
   * Hex HMAC-SHA256 of the other fields under the operator receipt key. Absent on a record written before the key
   * existed; those records do not authorise a merge.
   */
  mac?: string;
}

/** An operator's explicit decision to merge without a verification record. */
export interface WaiverRecord {
  branch: string;
  head: string;
  reason: string;
  recordedAt: string;
}

export interface Registry {
  version: 1;
  /** The branch that was active before the last `switch` (the `-` shortcut). */
  previous?: string;
  worktrees: RegistryEntry[];
  /** Newest last; capped at MAX_RECORDS. */
  verifications?: VerificationRecord[];
  waivers?: WaiverRecord[];
}

export const MAX_RECORDS = 100;
export const MAX_FIELD_LENGTH = 400;
export const MAX_BRANCH_LENGTH = 1024;

function parseRecords<T extends object>(value: unknown, keys: readonly string[], name: string, optional: readonly string[] = []): T[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_RECORDS) throw new Error(`${name} must be an array of at most ${MAX_RECORDS} records`);
  const allowed = new Set([...keys, ...optional]);
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${name} record is not an object`);
    const record = item as Record<string, unknown>;
    for (const key of Object.keys(record)) if (!allowed.has(key)) throw new Error(`unexpected ${name} field '${key}'`);
    for (const key of [...keys, ...optional]) {
      if (optional.includes(key) && record[key] === undefined) continue;
      if (key === "approvals_bypassed") {
        if (record[key] !== true) throw new Error("invalid approvals_bypassed");
        continue;
      }
      if (key === "sandbox_mode" && record[key] !== "dangerously_bypassed") throw new Error("invalid sandbox_mode");
      const maxLen = key === "branch" ? MAX_BRANCH_LENGTH : MAX_FIELD_LENGTH;
      if (typeof record[key] !== "string" || !(record[key] as string) || (record[key] as string).length > maxLen) {
        throw new Error(`${name}.${key} must be a short non-empty string`);
      }
    }
    return record as unknown as T;
  });
}

export function registryDir(commonDir: string): string {
  return path.join(commonDir, "nexus");
}

export function registryFile(commonDir: string): string {
  return path.join(registryDir(commonDir), "worktrees.json");
}

function emptyRegistry(): Registry {
  return { version: 1, worktrees: [] };
}

function parseRegistry(text: string): Registry {
  const raw = JSON.parse(text) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not an object");
  const root = raw as Record<string, unknown>;
  for (const key of Object.keys(root)) if (!["version", "previous", "worktrees", "verifications", "waivers"].includes(key)) throw new Error(`unexpected field '${key}'`);
  if (root.version !== 1) throw new Error("version must be 1");
  if (root.previous !== undefined && typeof root.previous !== "string") throw new Error("previous must be a string");
  if (!Array.isArray(root.worktrees) || root.worktrees.length > MAX_ENTRIES) throw new Error("worktrees must be an array of at most 500 entries");
  const worktrees = root.worktrees.map((item): RegistryEntry => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("entry is not an object");
    const entry = item as Record<string, unknown>;
    for (const key of Object.keys(entry)) if (!["branch", "path", "base", "createdAt", "vars"].includes(key)) throw new Error(`unexpected entry field '${key}'`);
    for (const key of ["branch", "path", "base", "createdAt"]) if (typeof entry[key] !== "string" || !(entry[key] as string)) throw new Error(`entry.${key} must be a non-empty string`);
    if (entry.vars !== undefined) {
      const vars = entry.vars as Record<string, unknown>;
      if (!vars || typeof vars !== "object" || Array.isArray(vars) || Object.values(vars).some((v) => typeof v !== "string")) throw new Error("entry.vars must map strings to strings");
    }
    return entry as unknown as RegistryEntry;
  });
  const verifications = parseRecords<VerificationRecord>(root.verifications, ["branch", "head", "tree", "verifier", "recordedAt"], "verifications", ["mac", "rules", "proof", "sandbox_mode", "approvals_bypassed"]);
  const waivers = parseRecords<WaiverRecord>(root.waivers, ["branch", "head", "reason", "recordedAt"], "waivers");
  return {
    version: 1, ...(root.previous !== undefined ? { previous: root.previous as string } : {}), worktrees,
    ...(verifications ? { verifications } : {}), ...(waivers ? { waivers } : {}),
  };
}

/** Never throws for a missing, corrupt or linked file: returns an empty registry and a warning instead. */
export function readRegistry(commonDir: string): { registry: Registry; warning?: string } {
  const file = registryFile(commonDir);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (err: any) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return { registry: emptyRegistry() };
    return { registry: emptyRegistry(), warning: `worktree registry unreadable: ${err?.code ?? "error"}` };
  }
  if (stat.isSymbolicLink()) return { registry: emptyRegistry(), warning: "worktree registry is a symbolic link; ignored (unreadable)" };
  if (!stat.isFile() || stat.size > REGISTRY_LIMIT_BYTES) return { registry: emptyRegistry(), warning: "worktree registry unreadable: not a regular file within 64 KiB" };
  try {
    return { registry: parseRegistry(readVerified(commonDir, file)) };
  } catch (err) {
    return { registry: emptyRegistry(), warning: `worktree registry invalid and ignored: ${(err as Error).message.slice(0, 120)}` };
  }
}

/** Evicts the oldest verification and waiver records until the registry fits within REGISTRY_LIMIT_BYTES. */
export function trimHistoryToFit(registry: Registry): void {
  const verifications = registry.verifications ? [...registry.verifications] : [];
  const waivers = registry.waivers ? [...registry.waivers] : [];

  while ((verifications.length > 0 || waivers.length > 0) && Buffer.byteLength(`${JSON.stringify({ ...registry, verifications, waivers }, null, 1)}\n`) > REGISTRY_LIMIT_BYTES) {
    const vOldest = verifications[0]?.recordedAt ?? "";
    const wOldest = waivers[0]?.recordedAt ?? "";
    if (verifications.length > 0 && (waivers.length === 0 || vOldest <= wOldest)) {
      verifications.shift();
    } else if (waivers.length > 0) {
      waivers.shift();
    }
  }

  if (registry.verifications) registry.verifications = verifications;
  if (registry.waivers) registry.waivers = waivers;
}

/** Atomically replaces the registry. Throws on a linked target or when the result would exceed 64 KiB. */
export function writeRegistry(commonDir: string, registry: Registry): void {
  trimHistoryToFit(registry);
  const text = `${JSON.stringify(registry, null, 1)}\n`;
  if (Buffer.byteLength(text) > REGISTRY_LIMIT_BYTES) throw new Error("worktree registry would exceed 64 KiB (too large); remove finished worktrees first");
  const file = registryFile(commonDir);
  mkdirVerified(commonDir, registryDir(commonDir));
  const existing = (() => { try { return fs.lstatSync(file); } catch { return undefined; } })();
  if (existing && !existing.isFile()) throw new SafePathError(`${file} is a symbolic link or not a regular file; refusing to replace it`);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const identity = writeExclusiveVerified(commonDir, tmp, text);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { unlinkVerified(commonDir, tmp, identity); } catch { /* left for the next prune; never removed by path */ }
    throw err;
  }
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
let lockDepth = 0;

/** How long a caller waits for the lock and when an old lock may be taken over. Mutable so tests can shorten the wait. */
export const lockSettings = { waitMs: 120_000, staleMs: 600_000, unreadableGraceMs: 30_000 };

/** Test seam: runs between judging a lock stale and taking it over. Not an extension point. */
export const lockSeams: { afterStaleCheck?: () => void } = {};

/**
 * The identity of the lock file when it is stale, else undefined. A checkout holds the lock for as long as it takes,
 * so a lock is stale only when its holder is gone (a dead pid on this host) or it is far older than any checkout.
 * A pid from another PID namespace (a container, `unshare`) reads as gone here, so the age rule is the only guard
 * against a holder in another namespace; see docs/WORKTREES.md.
 */
type WorktreeLockIdentity = Pick<fs.BigIntStats, "dev" | "ino" | "ctimeNs" | "mtimeNs"> & { contents: string | undefined };

function staleLockIdentity(commonDir: string, lock: string): WorktreeLockIdentity | undefined {
  const stat = fs.lstatSync(lock, { bigint: true });
  if (!stat.isFile()) return undefined;
  let pid = NaN;
  let contents: string | undefined;
  try {
    contents = readVerified(commonDir, lock);
    pid = Number.parseInt(contents.trim(), 10);
  } catch { /* unreadable: judge by age */ }
  const identity = (): WorktreeLockIdentity => ({ dev: stat.dev, ino: stat.ino, ctimeNs: stat.ctimeNs, mtimeNs: stat.mtimeNs, contents });
  if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
    try {
      process.kill(pid, 0);
    } catch (err: any) {
      if (err?.code === "ESRCH") return identity(); // the holder is gone
    }
  }
  const age = Date.now() - Number(stat.mtimeMs);
  // A lock with no readable pid: the holder created it and died before writing (or is about to write). A short grace
  // covers the writer; after that nobody is coming, so waiting out the full ten minutes would only block everyone.
  const unreadable = !(Number.isSafeInteger(pid) && pid > 0);
  return age > (unreadable ? Math.min(lockSettings.unreadableGraceMs, lockSettings.staleMs) : lockSettings.staleMs)
    ? identity()
    : undefined;
}

class LockTakeoverError extends Error {}

/**
 * Take over a stale lock. Reclaiming is serialised through a kernel-owned guard (`worktrees.lock.reclaim`, an flock
 * that is never unlinked, so a reclaimer killed mid-way cannot wedge it): two waiters that both found the lock stale
 * cannot both unlink, so one can never delete the live lock the other just created. Under the guard the lock is
 * judged again and unlinked only if it is still the file that was judged (device, inode, change and modification
 * time, plus lock contents to detect inode reuse). Without the `flock` utility a stale lock is reported, not taken.
 */
function takeOverStaleLock(commonDir: string, lock: string): void {
  let guard: FileGuard | null;
  try {
    guard = acquireFileGuard(`${lock}.reclaim`, { label: "Worktree lock reclaim guard" });
  } catch (err) {
    throw new LockTakeoverError(`a stale worktree lock exists at ${lock} but cannot be taken over safely here (${(err as Error).message}); remove it by hand once no nexus command is using this repository`);
  }
  if (!guard) return; // another process is reclaiming right now; look again on the next turn
  try {
    const judged = staleLockIdentity(commonDir, lock);
    if (!judged) return;
    lockSeams.afterStaleCheck?.();
    const now = fs.lstatSync(lock, { bigint: true });
    if (!now.isFile() || now.dev !== judged.dev || now.ino !== judged.ino || now.ctimeNs !== judged.ctimeNs || now.mtimeNs !== judged.mtimeNs) return;
    let contents: string | undefined;
    try { contents = readVerified(commonDir, lock); } catch { /* unreadable: retain the stat-only age-based decision */ }
    if (contents !== judged.contents) return;
    fs.unlinkSync(lock);
  } finally {
    releaseFileGuard(guard);
  }
}

/** Run an action under an exclusive lock file (taken over only from a dead holder or after lockSettings.staleMs), reentrant for the same process. */
export function withWorktreeLock<T>(commonDir: string, fn: () => T): T {
  if (lockDepth > 0) {
    lockDepth++;
    try {
      return fn();
    } finally {
      lockDepth--;
    }
  }
  mkdirVerified(commonDir, registryDir(commonDir));
  const lock = path.join(registryDir(commonDir), "worktrees.lock");
  let held = false;
  let identity: ReturnType<typeof writeExclusiveVerified> | undefined;
  let ownerContents: string | undefined;
  for (let attempt = 0; attempt * 50 < lockSettings.waitMs && !held; attempt++) {
    try {
      ownerContents = `${process.pid}:${randomUUID()}`;
      identity = writeExclusiveVerified(commonDir, lock, ownerContents);
      held = true;
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      try {
        takeOverStaleLock(commonDir, lock);
      } catch (takeoverError) {
        if (takeoverError instanceof LockTakeoverError) throw takeoverError;
        /* raced with the holder */
      }
      Atomics.wait(sleeper, 0, 0, 50);
    }
  }
  if (!held || !identity) throw new Error("worktree registry is locked by another process; retry");
  lockDepth = 1;
  try {
    return fn();
  } finally {
    lockDepth = 0;
    try {
      if (readVerified(commonDir, lock) === ownerContents) unlinkVerified(commonDir, lock, identity);
    } catch { /* another owner replaced the lock; leave it for that owner or stale-lock recovery */ }
  }
}

/**
 * A registry that exists but does not parse reads as empty; writing the next change over it would silently drop the
 * `previous` branch and reserved per-branch variables. It is renamed to `worktrees.json.corrupt-<time>` first (kept for
 * inspection, never deleted by Nexus). A symbolic link or non-regular file is left for writeRegistry to refuse.
 */
function setAsideCorruptRegistry(commonDir: string): void {
  const { warning } = readRegistry(commonDir);
  if (!warning) return;
  const file = registryFile(commonDir);
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); } catch { return; }
  if (!stat.isFile()) return;
  fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
}

/** Read, change and write the registry under an exclusive lock file (see withWorktreeLock for when it is taken over). */
export function updateRegistry<T>(commonDir: string, change: (registry: Registry) => T): T {
  return withWorktreeLock(commonDir, () => {
    setAsideCorruptRegistry(commonDir);
    const { registry } = readRegistry(commonDir);
    const result = change(registry);
    writeRegistry(commonDir, registry);
    return result;
  });
}

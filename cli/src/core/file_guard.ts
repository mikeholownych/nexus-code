/** Kernel-owned file guard shared by upgrade recovery and multi-file state transactions. */
import * as fs from "node:fs";
import { flockSync } from "fs-ext-extra-prebuilt";

export interface FileGuard { path: string; fd: number }
export type FileLockProvider = typeof flockSync;
const released = new WeakSet<FileGuard>();

export interface FileGuardOptions {
  label?: string;
  waitMs?: number;
  mode?: "exclusive" | "shared";
  /** Test seam for lock-provider failures; production uses the native kernel flock binding. */
  lock?: FileLockProvider;
}

/** Rejects a guard we do not solely own: wrong type, foreign owner, or permissive mode. */
function validateGuardIdentity(guardPath: string, fd: number, label: string): void {
  const self = fs.fstatSync(fd);
  if (!self.isFile()) throw new Error(`${label} is not a regular file`);
  if (typeof process.getuid === "function" && self.uid !== process.getuid()) throw new Error(`${label} is not owned by the running user`);
  if ((self.mode & 0o077) !== 0) throw new Error(`${label} has unsafe permissions (${(self.mode & 0o777).toString(8)})`);
  if (self.nlink !== 1) throw new Error(`${label} has unexpected hard links`);
  const current = fs.lstatSync(guardPath, { throwIfNoEntry: false });
  if (!current?.isFile() || current.ino !== self.ino || current.dev !== self.dev) throw new Error(`${label} path is redirected`);
}

function openGuardFile(guardPath: string, label: string): number {
  // Fail closed on platforms without no-follow/non-blocking open support.
  if (fs.constants.O_NOFOLLOW === undefined || fs.constants.O_NONBLOCK === undefined) {
    throw new Error(`${label} requires O_NOFOLLOW/O_NONBLOCK open support`);
  }
  let fd: number;
  let created = false;
  try {
    // O_CREAT|O_EXCL never follows a symlink, so creation is race-free.
    fd = fs.openSync(guardPath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NONBLOCK, 0o600);
    created = true;
  } catch (error: any) {
    if (error.code !== "EEXIST") throw error;
    try {
      // The kernel refuses to follow a symlinked path under O_NOFOLLOW (ELOOP)
      // and O_NONBLOCK prevents any special file from blocking the open, so no
      // check-to-open race exists; identity is then verified on the descriptor.
      fd = fs.openSync(guardPath, fs.constants.O_RDWR | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    } catch (openError: any) {
      if (openError.code === "ELOOP") throw new Error(`${label} path is redirected`);
      throw openError;
    }
  }
  try { if (created) fs.fchmodSync(fd, 0o600); validateGuardIdentity(guardPath, fd, label); }
  catch (error) { fs.closeSync(fd); throw error; }
  return fd;
}

/**
 * Returns null on contention; every unsuccessful path closes its descriptor.
 * The caller retains the descriptor that owns the kernel flock through its
 * critical section. Never unlink or replace a guard: process exit releases the
 * lock in the kernel.
 */
/** Longest pause between two attempts on a held guard. */
const MAX_BACKOFF_MS = 8;

export function acquireFileGuard(guardPath: string, options: FileGuardOptions = {}): FileGuard | null {
  const label = options.label ?? "File guard";
  const waitMs = options.waitMs ?? 0;
  if (!Number.isSafeInteger(waitMs) || waitMs < 0) throw new Error("Invalid file-guard wait bound");
  const fd = openGuardFile(guardPath, label);
  const lock = options.lock ?? flockSync;
  const flags = options.mode === "shared" ? "shnb" : "exnb";
  const deadline = Date.now() + waitMs;
  try {
    // Holders cycle the lock faster than any fixed slow poll can observe (#1637): start short, stay short, and
    // jitter so that waiters do not fall into step with a holder.
    for (let backoffMs = 1; ; backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS)) {
      try {
        lock(fd, flags);
        validateGuardIdentity(guardPath, fd, label);
        return { path: guardPath, fd };
      } catch (error: unknown) {
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if (code !== "EWOULDBLOCK" && code !== "EAGAIN") {
          throw new Error(`${label} acquisition failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) { fs.closeSync(fd); return null; }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(backoffMs * (0.5 + Math.random() / 2), remaining));
      }
    }
  } catch (error) {
    try { fs.closeSync(fd); } catch {}
    throw error;
  }
}

export function releaseFileGuard(guard: FileGuard | null): void {
  if (!guard || released.has(guard)) return;
  // A failed close may already have released the descriptor. Never close it twice.
  released.add(guard);
  fs.closeSync(guard.fd);
}

export function releaseFileGuards(guards: Iterable<FileGuard | null>): void {
  const errors: unknown[] = [];
  for (const guard of guards) {
    try { releaseFileGuard(guard); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Could not release all file guards");
}

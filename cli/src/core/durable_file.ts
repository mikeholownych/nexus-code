/**
 * Durable file primitives shared by the task-state store, the session store and the compaction archive.
 *
 * `writeFileDurably`: write a temporary file, rename it over the target. A reader sees either the previous complete
 * file or the new complete file, also after the process dies. Inside `withDurableSync` the file and directory are also
 * fsynced, so the new file survives an OS crash or power loss once the call returns.
 *
 * `appendLinesDurably`: append whole JSON lines and always fsync (the compaction archive: every record that names a
 * compaction relies on it). A crash can leave at most one torn trailing line, counted by readers as unreadable.
 *
 * Archive lines carry the id of the compaction that wrote them. Compaction writes its archive lines *before* any record
 * that names the compaction as committed (core/agent commitCompaction), so a record never claims originals the archive
 * lacks; lines of a compaction no record committed (the process died between the two writes) still hold originals that
 * every surviving record also holds in its messages, and readers set them aside as uncommitted rather than duplicate.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Returns true if ~/.nexus exists and is more permissive than 0700 (mode & 0o077 !== 0).
 * Used for the startup banner in REPL, TUI sidecar, and UI (SPEC-08 §4).
 */
export function isNexusDirPermissive(home = os.homedir()): boolean {
  try {
    const nexusDir = path.join(home, ".nexus");
    if (!fs.existsSync(nexusDir)) return false;
    const stat = fs.statSync(nexusDir);
    return (stat.mode & 0o077) !== 0;
  } catch {
    return false;
  }
}

function fsyncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch {
    // Some filesystems do not support fsync on directories; the rename itself is still atomic.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Fsyncs a directory and propagates unsupported-operation and I/O failures.
 * Deletion code uses this before removing dependent files so it never reports
 * a durable primary removal when the containing directory cannot be synced.
 */
export function fsyncDirectoryDurably(dir: string): void {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

let syncDepth = 0;

/**
 * Runs `fn` with record writes synced to stable storage (fsync of the file and its directory). Used at the points a
 * later action depends on: a compaction commit, a segment checkpoint, the end of a turn. Outside it, record writes are
 * still atomic (temp file + rename), which is what survives process death; fsync adds survival of an OS crash or power
 * loss and costs tens of milliseconds per write, so routine mid-turn progress saves do not pay it.
 */
export function withDurableSync<T>(fn: () => T): T {
  syncDepth++;
  try {
    return fn();
  } finally {
    syncDepth--;
  }
}

/**
 * Ensures that `dirPath` and any missing parent directories exist with private permissions (0700),
 * regardless of the process umask (REQ-PER-101).
 *
 * Only newly created directories have their mode explicitly set to 0700; existing directories
 * are left untouched so that `doctor --fix` can opt-in to tightening existing installations.
 */
export function ensurePrivateDir(dirPath: string): void {
  const resolved = path.resolve(dirPath);
  if (fs.existsSync(resolved)) {
    return;
  }
  const toCreate: string[] = [];
  let curr = resolved;
  while (curr && !fs.existsSync(curr)) {
    toCreate.push(curr);
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  for (const d of toCreate) {
    try {
      fs.chmodSync(d, 0o700);
    } catch {
      // Ignore on filesystems that do not support POSIX chmod
    }
  }
}

/**
 * Creates a brand-new private directory (0700) without `recursive: true`, throwing `EEXIST`
 * if the path already exists so callers can claim exclusive ownership before populating it.
 */
export function createExclusivePrivateDir(dirPath: string): void {
  const resolved = path.resolve(dirPath);
  fs.mkdirSync(resolved, { mode: 0o700 });
  try {
    fs.chmodSync(resolved, 0o700);
  } catch {
    // Ignore on filesystems that do not support POSIX chmod
  }
}

/** Writes every byte of `bytes` to `fd`, retrying short writes; a write that makes no progress fails instead of looping. */
export function writeFully(fd: number, bytes: Buffer, failure: string): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = fs.writeSync(fd, bytes, offset, bytes.byteLength - offset, null);
    if (written <= 0) throw new Error(failure);
    offset += written;
  }
}

export interface WritePrivateFileOptions {
  durable?: boolean;
  mode?: number;
  encoding?: BufferEncoding;
}

/**
 * Writes a private file with mode 0600 (or specified mode), ensuring parent directory is 0700 (REQ-PER-101).
 * Writes atomically via temporary file and rename.
 * When `durable` is true (or during withDurableSync), the file and directory are fsynced.
 */
export function writePrivateFile(
  target: string,
  data: string | NodeJS.ArrayBufferView,
  options?: WritePrivateFileOptions
): void {
  const dir = path.dirname(target);
  ensurePrivateDir(dir);
  const temp = `${target}.${randomUUID()}.tmp`;
  writePrivateFileUsingTemp(target, temp, data, options);
}

/** Publish through a newly created sibling. Exposed for deterministic collision tests. */
export function writePrivateFileUsingTemp(
  target: string, temp: string, data: string | NodeJS.ArrayBufferView, options?: WritePrivateFileOptions
): void {
  const dir = path.dirname(target);
  if (path.resolve(path.dirname(temp)) !== path.resolve(dir) || path.resolve(temp) === path.resolve(target)) {
    throw new Error("Private temporary file must be a distinct sibling");
  }
  const mode = options?.mode ?? 0o600;
  const sync = (options?.durable ?? false) || syncDepth > 0;
  let fd: number | undefined;
  let identity: fs.Stats | undefined;
  let published = false;
  try {
    fd = fs.openSync(temp, "wx", mode);
    identity = fs.fstatSync(fd);
    if (process.platform !== "win32") fs.fchmodSync(fd, mode);
    const bytes = typeof data === "string"
      ? Buffer.from(data, options?.encoding ?? "utf8")
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    writeFully(fd, bytes, "Could not write the complete private file before rename.");
    if (sync) fs.fsyncSync(fd);
    const closing = fd;
    fd = undefined;
    fs.closeSync(closing);
    fs.renameSync(temp, target);
    published = true;
    if (sync) fsyncDirectory(dir);
  } finally {
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } finally {
      if (identity && !published) {
        const current = fs.lstatSync(temp, { throwIfNoEntry: false });
        if (current && current.dev === identity.dev && current.ino === identity.ino) fs.unlinkSync(temp);
      }
    }
  }
}

export interface AppendPrivateFileOptions {
  mode?: number;
  encoding?: BufferEncoding;
  durable?: boolean;
}

/**
 * Appends data to a private file with mode 0600 (or specified mode), ensuring parent directory is 0700 (REQ-PER-101).
 * If the file is newly created, it is explicitly chmodded to `mode`.
 */
export function appendPrivateFile(
  target: string,
  data: string | NodeJS.ArrayBufferView,
  options?: AppendPrivateFileOptions
): void {
  const dir = path.dirname(target);
  ensurePrivateDir(dir);
  const mode = options?.mode ?? 0o600;
  const isDurable = options?.durable ?? false;
  const sync = isDurable || syncDepth > 0;
  const created = !fs.existsSync(target);

  const fd = fs.openSync(target, "a", mode);
  try {
    if (created) {
      try {
        fs.chmodSync(target, mode);
      } catch {}
    }
    const bytes = typeof data === "string"
      ? Buffer.from(data, options?.encoding ?? "utf8")
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    writeFully(fd, bytes, "Could not append the complete data to the private file.");
    if (sync) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (created && sync) fsyncDirectory(dir);
}

export function writeFileDurably(target: string, data: string, mode = 0o600): void {
  writePrivateFile(target, data, { durable: true, mode });
}

/** True when the file has content and its last byte is not a newline (an unterminated or torn final record). */
function endsWithoutNewline(fd: number): boolean {
  const size = fs.fstatSync(fd).size;
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  if (fs.readSync(fd, last, 0, 1, size - 1) !== 1) throw new Error("Could not inspect the end of the archive before appending.");
  return last[0] !== 0x0a;
}

export function appendLinesDurably(target: string, lines: string[], mode = 0o600): void {
  if (!lines.length) return;
  const created = !fs.existsSync(target);
  const dir = path.dirname(target);
  ensurePrivateDir(dir);
  // "a+" lets the writer look at the final byte: a torn or unterminated last record must not absorb the new group.
  const fd = fs.openSync(target, "a+", mode);
  try {
    if (created) {
      try {
        fs.chmodSync(target, mode);
      } catch {}
    }
    const group = Buffer.from(`${lines.join("\n")}\n`, "utf8");
    const separator = endsWithoutNewline(fd) ? Buffer.from("\n") : Buffer.alloc(0);
    writeFully(fd, Buffer.concat([separator, group]), "Could not append the complete archive group.");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (created) fsyncDirectory(dir);
}

export interface ArchiveLine<M> {
  archivedAt: string;
  /** The compaction that wrote this line; absent on lines written before compactions had ids (treated as committed). */
  compactionId?: string;
  /** CX-2: the compaction's record, on its first line only (extra key: builds that predate it ignore it). */
  record?: unknown;
  message: M;
}

export interface ArchiveRead<M> {
  messages: M[];
  /** Lines that could not be parsed (a torn trailing line after a crash mid-append, or damage). */
  unreadableLines: number;
  /** Lines of compactions no record committed (process death between archive and record): set aside, not lost. */
  uncommittedLines: number;
  /** Compactions the reader expected (committed by its record) that have no line in the archive. */
  missingCompactions: string[];
  /** CX-2: each readable compaction's own archived messages (in archive order) and its record, when it has one. */
  byCompaction?: Map<string, { messages: M[]; record?: unknown }>;
}

/**
 * Reads an archive file. With `committed`, only lines of those compactions (and of legacy lines without an id) are
 * returned; the rest are counted as uncommitted. Without it, every readable line is returned.
 * An optional byte limit uses an owner-only regular file descriptor and bounds the read even if the file grows.
 */
export function readArchiveLines<M>(
  file: string,
  committed?: ReadonlySet<string>,
  options?: { privateByteLimit: number },
): ArchiveRead<M> {
  let raw = "";
  try {
    raw = options ? readBoundedPrivateArchive(file, options.privateByteLimit) : fs.readFileSync(file, "utf8");
  } catch {
    return { messages: [], unreadableLines: 0, uncommittedLines: 0, missingCompactions: committed ? [...committed] : [] };
  }
  const messages: M[] = [];
  const seen = new Set<string>();
  const byCompaction = new Map<string, { messages: M[]; record?: unknown }>();
  let unreadableLines = 0;
  let uncommittedLines = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let parsed: ArchiveLine<M>;
    try {
      parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || !Object.hasOwn(parsed, "message")) {
        unreadableLines++;
        continue;
      }
    } catch {
      unreadableLines++;
      continue;
    }
    if (parsed.compactionId) {
      if (committed && !committed.has(parsed.compactionId)) {
        uncommittedLines++;
        continue;
      }
      seen.add(parsed.compactionId);
      const group = byCompaction.get(parsed.compactionId) ?? { messages: [] as M[] };
      group.messages.push(parsed.message);
      if (parsed.record !== undefined && group.record === undefined) group.record = parsed.record;
      byCompaction.set(parsed.compactionId, group);
    }
    messages.push(parsed.message);
  }
  const missingCompactions = committed ? [...committed].filter((id) => !seen.has(id)) : [];
  return { messages, unreadableLines, uncommittedLines, missingCompactions, byCompaction };
}

function readBoundedPrivateArchive(file: string, limit: number): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.nlink !== 1 ||
      (typeof process.geteuid === "function" && stat.uid !== process.geteuid()) || stat.size > limit) {
      throw new Error("Archive is not a bounded private file");
    }
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== stat.size) throw new Error("Archive size changed during the read");
    return buffer.toString("utf8", 0, length);
  } finally {
    fs.closeSync(fd);
  }
}

/** DM1 initialization changes only the nested ignore file. The root preview requires a separate authorized edit. */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { flockSync } from "fs-ext-extra-prebuilt";
import { isWorkspaceTrusted } from "../workspace_trust.js";
import { memoryAncestorExcluded, previewMemoryIgnore, previewMemoryRoot, verifyMemoryIgnore } from "./memory_ignore.js";

type Initialization =
  | { status: "ready" }
  | { status: "MEMORY_IGNORE_UNSAFE"; rootPreview?: { before: string | null; after: string } };

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("MEMORY_IGNORE_UNSAFE");
}

// Anchor all mutations at open directory descriptors. Refuse if this host cannot name them.
function directory(fd: number, expected: string): string {
  const dir = "/proc/self/fd/" + fd;
  const stat = fs.fstatSync(fd);
  check(stat.isDirectory() && stat.uid === process.getuid!() && fs.readlinkSync(dir) === expected);
  return dir;
}

function snapshot(name: string) {
  const stat = fs.lstatSync(name, { throwIfNoEntry: false });
  if (!stat) return null;
  check(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid!());
  const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const current = fs.fstatSync(fd);
    check(current.isFile() && current.uid === process.getuid!() && current.nlink === 1 &&
      current.dev === stat.dev && current.ino === stat.ino && current.size <= 65536);
    const bytes = Buffer.alloc(65537);
    const size = fs.readSync(fd, bytes);
    check(size === current.size);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
    return { text, dev: current.dev, ino: current.ino, mode: current.mode };
  } finally {
    fs.closeSync(fd);
  }
}

function publish(fd: number, expected: string): void {
  const dir = directory(fd, expected);
  const target = dir + "/.gitignore";
  const old = snapshot(target);
  const content = previewMemoryIgnore(old?.text ?? "");
  if (content === old?.text) {
    // A previous attempt may have failed to sync the rename.
    fs.fsyncSync(fd);
    return;
  }
  check(!old || ((old.mode & 0o200) !== 0 && !(old.mode & 0o7000)));
  const temp = dir + "/.gitignore." + randomUUID();
  const file = fs.openSync(temp, "wx", 0o600);
  let published = false;
  try {
    fs.writeFileSync(file, content);
    fs.fchmodSync(file, old ? old.mode & 0o777 : 0o600);
    fs.fsyncSync(file);
    directory(fd, expected);
    const now = snapshot(target);
    check(now?.dev === old?.dev && now?.ino === old?.ino && now?.mode === old?.mode && now?.text === old?.text);
    const staged = fs.fstatSync(file);
    const named = fs.lstatSync(temp);
    check(staged.dev === named.dev && staged.ino === named.ino && staged.nlink === 1 &&
      staged.size === Buffer.byteLength(content));
    check(snapshot(temp)?.text === content);
    fs.renameSync(temp, target);
    published = true;
    fs.fsyncSync(fd);
    const committed = snapshot(target);
    check(committed?.ino === staged.ino && committed.dev === staged.dev && committed.text === content);
  } finally {
    try {
      if (!published) {
        const named = fs.lstatSync(temp, { throwIfNoEntry: false });
        const staged = fs.fstatSync(file);
        if (named?.dev === staged.dev && named.ino === staged.ino) fs.unlinkSync(temp);
      }
    } finally {
      fs.closeSync(file);
    }
  }
}

function initializeLocked(root: string, fd: number): Initialization {
  const dir = directory(fd, root);
  if (memoryAncestorExcluded(root)) {
    const before = snapshot(dir + "/.gitignore")?.text ?? null;
    const after = previewMemoryRoot(before ?? "", true);
    check(before !== after);
    return { status: "MEMORY_IGNORE_UNSAFE", rootPreview: { before, after } };
  }
  const nexus = dir + "/.nexus";
  if (!fs.lstatSync(nexus, { throwIfNoEntry: false })) fs.mkdirSync(nexus, { mode: 0o700 });
  fs.fsyncSync(fd);
  const nested = fs.openSync(nexus, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    publish(nested, path.join(root, ".nexus"));
    verifyMemoryIgnore(root);
    return { status: "ready" };
  } finally {
    fs.closeSync(nested);
  }
}

/** Call only at an authorized initialization boundary. A ready result grants no future write authority. */
export function initializeMemoryIgnore(workspace: string, mode: "writable" | "read-only" | "frozen"): Initialization {
  try {
    check(mode === "writable" && process.platform === "linux" && typeof process.getuid === "function");
    const root = path.resolve(workspace);
    check(fs.realpathSync(root) === root && isWorkspaceTrusted(root));
    const fd = fs.openSync(root, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      // Lock the directory itself. No project state file may precede the ignore policy.
      flockSync(fd, "exnb");
      return initializeLocked(root, fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { status: "MEMORY_IGNORE_UNSAFE" };
  }
}

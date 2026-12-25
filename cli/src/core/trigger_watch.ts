/**
 * BG-3: the file-change watcher of one trigger. Bounded in every direction, and quiet by design:
 *
 *  - at most `maxDirs` directories are watched (the walk starts at the directory each glob names and never follows a
 *    symbolic link), and the runner shares one `DirBudget` across all its watchers;
 *  - at most `maxPending` distinct changed paths wait for the next window; later ones are only counted (`droppedPending`);
 *  - events are coalesced: the first event opens a window of `debounceMs` and everything inside it is one batch.
 *    The watcher holds no timer: the runner's tick calls `drain`, so a closed watcher leaves nothing behind;
 *  - `.git/`, `.nexus/` and the trigger files never count (trigger_paths.ts), and a path whose real path leaves the
 *    workspace is dropped and counted (`droppedEscape`);
 *  - a watcher error (inotify limits, a vanished directory) is kept in `errors` and shown, never swallowed.
 *
 * What an event carries is the workspace-relative path only, and the watcher decides nothing about firing.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { globToRegExp, globWatchRoot, isExcludedEventPath, isInside, resolveInside, EXCLUDED_SEGMENTS } from "./trigger_paths.js";

export const DEFAULT_MAX_DIRS = 256;
export const DEFAULT_MAX_TOTAL_DIRS = 1024;
export const DEFAULT_MAX_PENDING = 1000;
export const DEFAULT_DEBOUNCE_MS = 2_000;
const MAX_ERRORS = 5;

/** Reject a watch path if any existing component below the real workspace is a symlink. */
function hasSymlinkComponent(workspace: string, target: string): boolean {
  const relative = path.relative(workspace, target);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) return true;
  let current = workspace;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      return true;
    }
  }
  return false;
}

/** Return the canonical path only when it still resolves to a real directory inside the workspace. */
function safeWatchDirectory(workspace: string, target: string): string | undefined {
  if (hasSymlinkComponent(workspace, target)) return undefined;
  try {
    const real = fs.realpathSync(target);
    return isInside(real, workspace) && fs.statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

export type WatchFactory = (dir: string, listener: (event: string, name: string | Buffer | null) => void) => fs.FSWatcher;

/** Directories the runner may watch in all, across triggers. */
export class DirBudget {
  private used = 0;
  constructor(readonly max: number = DEFAULT_MAX_TOTAL_DIRS) {}
  take(): boolean {
    if (this.used >= this.max) return false;
    this.used++;
    return true;
  }
  give(count: number): void {
    this.used = Math.max(0, this.used - count);
  }
}

export interface WatchBatch {
  /** Distinct changed paths, workspace-relative with `/`, sorted. */
  paths: string[];
  /** Paths beyond the pending bound that were counted but not kept. */
  droppedPending: number;
  /** Paths that resolved outside the workspace in this window. */
  droppedEscape: number;
  droppedOverlap?: number;
}

export interface FileWatcherOptions {
  /** The workspace's real path. */
  workspace: string;
  globs: readonly string[];
  budget: DirBudget;
  maxDirs?: number;
  maxPending?: number;
  debounceMs?: number;
  watch?: WatchFactory;
  /** The clock `drain` is called with (epoch ms). */
  now?: () => number;
  /** Monotonic elapsed clock, independent of wall-clock adjustments. */
  elapsedNow?: () => number;
  isBusy?: () => boolean;
}

const defaultWatch: WatchFactory = (dir, listener) => fs.watch(dir, { persistent: false }, listener);

export class FileTriggerWatcher {
  private readonly matchers: RegExp[];
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly pending = new Set<string>();
  private readonly busy = new Set<string>();
  private readonly identities = new Map<string, string>();
  private failures = 0;
  private retryAt = 0;
  private firstAt: number | undefined;
  private droppedPending = 0;
  private droppedEscape = 0;
  private rescan = true;
  private closed = false;
  readonly errors: string[] = [];
  /** The walk reached `maxDirs` or the shared budget: some directories are not watched. */
  truncated = false;

  constructor(private readonly options: FileWatcherOptions) {
    this.matchers = options.globs.map(globToRegExp);
  }

  get dirs(): number {
    return this.watchers.size;
  }

  private note(message: string): void {
    if (this.errors.length < MAX_ERRORS && !this.errors.includes(message)) this.errors.push(message);
  }

  /** Watches every directory the globs need that is not watched yet. Called by the runner's tick, cheap when nothing changed. */
  reconcile(): void {
    if (this.closed) return;
    const clock = this.options.elapsedNow?.() ?? Date.now();
    for (const [dir, identity] of this.identities) {
      if (this.directoryIdentity(dir) !== identity) { this.detach(dir); this.rescan = true; }
    }
    if (!this.rescan && !this.truncated && !this.failures) return;
    if (clock < this.retryAt) return;
    this.rescan = false;
    const maxDirs = this.options.maxDirs ?? DEFAULT_MAX_DIRS;
    const roots = new Map<string, number>();
    for (const glob of this.options.globs) {
      const { prefix, depth } = globWatchRoot(glob);
      const root = path.join(this.options.workspace, ...prefix);
      roots.set(root, Math.max(roots.get(root) ?? 0, depth));
    }
    const desired = new Set<string>();
    const walk: Array<[string, number]> = [...roots.entries()];
    const visited = new Map<string, number>();
    const currentErrors: string[] = [];
    const note = (message: string) => { if (currentErrors.length < MAX_ERRORS && !currentErrors.includes(message)) currentErrors.push(message); };
    for (let i = 0; i < walk.length; i++) {
      const [dir, depth] = walk[i]!;
      if (visited.has(dir) && visited.get(dir)! >= depth) continue;
      visited.set(dir, depth);
      if (hasSymlinkComponent(this.options.workspace, dir)) { note(`cannot watch ${path.relative(this.options.workspace, dir)}: symbolic link in path`); continue; }
      let target = dir;
      while (isInside(target, this.options.workspace) && !safeWatchDirectory(this.options.workspace, target)) {
        if (target === this.options.workspace) break;
        target = path.dirname(target);
      }
      const safe = safeWatchDirectory(this.options.workspace, target);
      if (!safe) { note(`cannot watch ${path.relative(this.options.workspace, dir) || "."}: not a safe directory`); continue; }
      desired.add(safe);
      // Bound the walk as well as the handles.
      if (desired.size > maxDirs) break;
      // Revisit fallback roots even if a rename notification was missed.
      if (target !== dir) { this.rescan = true; continue; }
      if (depth <= 0) continue;
      try {
        for (const entry of fs.readdirSync(safe, { withFileTypes: true })) {
          if (entry.isDirectory() && !entry.isSymbolicLink() && !EXCLUDED_SEGMENTS.includes(entry.name))
            walk.push([path.join(dir, entry.name), depth - 1]);
        }
      } catch (error) { note(`cannot read ${dir}: ${(error as NodeJS.ErrnoException).code ?? "error"}`); }
    }
    // Release obsolete fallback watches before acquiring their replacement slots.
    for (const dir of this.watchers.keys()) if (!desired.has(dir)) this.detach(dir);
    this.truncated = false;
    let failed = false;
    for (const dir of desired) {
      if (this.watchers.has(dir)) continue;
      if (this.watchers.size >= maxDirs || !this.options.budget.take()) { this.truncated = true; continue; }
      if (!this.attach(dir)) { this.options.budget.give(1); failed = true; }
    }
    if (this.truncated) note(`watching stopped at ${this.watchers.size} directories (limit ${maxDirs}, shared limit ${this.options.budget.max}); changes in the others are not seen`);
    if (failed) for (const error of this.errors) note(error);
    this.errors.splice(0, this.errors.length, ...currentErrors);
    this.failures = failed ? this.failures + 1 : 0;
    this.retryAt = failed ? clock + Math.min(30_000, 250 * 2 ** Math.min(this.failures - 1, 7)) : 0;
  }

  private directoryIdentity(dir: string): string | undefined {
    try {
      if (safeWatchDirectory(this.options.workspace, dir) !== dir) return undefined;
      const stat = fs.statSync(dir);
      return `${stat.dev}:${stat.ino}`;
    } catch { return undefined; }
  }

  private detach(dir: string): void {
    const watcher = this.watchers.get(dir);
    if (!watcher) return;
    this.watchers.delete(dir);
    this.identities.delete(dir);
    try { watcher.close(); } catch { /* already closed */ }
    this.options.budget.give(1);
  }

  private attach(dir: string): boolean {
    const watch = this.options.watch ?? defaultWatch;
    try {
      const safeDir = safeWatchDirectory(this.options.workspace, dir);
      if (!safeDir) {
        this.note(`cannot watch ${path.relative(this.options.workspace, dir) || "."}: path is not a real directory inside the workspace`);
        return false;
      }
      const identity = this.directoryIdentity(safeDir);
      if (!identity) return false;
      const watcher = watch(safeDir, (event, name) => {
        if (this.watchers.get(safeDir) === watcher) this.onEvent(safeDir, event, name);
      });
      // Recheck after attachment so a path replaced during the filesystem call is closed immediately.
      if (this.directoryIdentity(safeDir) !== identity) {
        watcher.close();
        this.note(`cannot watch ${path.relative(this.options.workspace, safeDir) || "."}: path changed while attaching`);
        return false;
      }
      watcher.on("error", (error: NodeJS.ErrnoException) => {
        this.note(`watching ${path.relative(this.options.workspace, safeDir) || "."} failed: ${error.code ?? error.message}`);
        if (this.watchers.get(safeDir) !== watcher) return;
        this.detach(safeDir);
        this.rescan = true;
        this.failures++;
        this.retryAt = (this.options.elapsedNow?.() ?? Date.now()) + Math.min(30_000, 250 * 2 ** Math.min(this.failures - 1, 7));
      });
      this.watchers.set(safeDir, watcher);
      this.identities.set(safeDir, identity);
      return true;
    } catch (error) {
      this.note(`cannot watch ${path.relative(this.options.workspace, dir) || "."}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
      return false;
    }
  }

  private onEvent(dir: string, event: string, name: string | Buffer | null): void {
    if (this.closed || name === null) return;
    const absolute = path.join(dir, String(name));
    const relative = path.relative(this.options.workspace, absolute).split(path.sep).join("/");
    if (relative === "" || relative.startsWith("../") || relative === ".." || isExcludedEventPath(relative)) return;
    // A directory that appeared or went: look for directories to watch again at the next tick.
    if (event === "rename") this.rescan = true;
    if (!this.matchers.some((matcher) => matcher.test(relative))) return;
    if (resolveInside(this.options.workspace, absolute) === undefined) {
      this.droppedEscape++;
      return;
    }
    if (this.options.isBusy?.()) {
      if (this.busy.size < (this.options.maxPending ?? DEFAULT_MAX_PENDING)) this.busy.add(relative);
      else this.droppedPending++;
      this.firstAt ??= this.options.elapsedNow?.() ?? this.options.now?.() ?? Date.now();
      return;
    }
    if (this.pending.has(relative)) return;
    if (this.pending.size >= (this.options.maxPending ?? DEFAULT_MAX_PENDING)) {
      this.droppedPending++;
      return;
    }
    this.pending.add(relative);
    this.firstAt ??= this.options.elapsedNow?.() ?? this.options.now?.() ?? Date.now();
  }

  /** The batch of the window that has ended (its first event is `debounceMs` old), or undefined. Resets the window. */
  drain(nowMs: number): WatchBatch | undefined {
    if (this.closed) return undefined;
    const drops = this.droppedPending > 0 || this.droppedEscape > 0;
    if (this.firstAt === undefined ? !drops : (this.options.elapsedNow?.() ?? nowMs) - this.firstAt < (this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS)) return undefined;
    const batch: WatchBatch = { paths: [...this.pending].sort(), droppedPending: this.droppedPending, droppedEscape: this.droppedEscape, ...(this.busy.size ? { droppedOverlap: this.busy.size } : {}) };
    this.busy.clear();
    this.pending.clear();
    this.firstAt = undefined;
    this.droppedPending = 0;
    this.droppedEscape = 0;
    return batch;
  }

  /** Memory held right now, for tests of the bound. */
  pendingCount(): number {
    return this.pending.size;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const watcher of this.watchers.values()) {
      try { watcher.close(); } catch { /* already closed */ }
    }
    this.options.budget.give(this.watchers.size);
    this.identities.clear();
    this.busy.clear();
    this.watchers.clear();
    this.pending.clear();
  }
}

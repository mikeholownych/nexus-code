/**
 * What a sandboxed command may read but not change in the workspace's own repository. Git runs programs that a
 * repository's configuration and hooks name, and the host runs Git there (Nexus's status and commits, the operator's own
 * commands), so a command that could write those files could run a program outside its sandbox. Everything else in `.git`
 * (the index, objects, refs, HEAD) stays writable: a command can still stage, commit and switch branches.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { readSmallFile, redirectReason, rememberRepositoryPresence } from "./checkout_trust.js";
import { pinHostGit } from "./host_git_path.js";

export interface GitSettingsLock {
  /** Why no sandboxed command may be built: a setting that cannot be held read-only would stay replaceable. */
  refusal?: string;
  /** Existing files and directories inside the workspace, to be mounted read-only onto themselves. */
  readOnly: string[];
  /**
   * The directories between the workspace and those, parents first. A mount point cannot be renamed, but a directory that
   * only contains one can, taking the lock with it, so each is mounted (writable) onto itself.
   */
  pins: string[];
}

export interface GitSettingsLockOptions {
  /** Hold all of `.git` read-only and create nothing: a read-only session leaves the repository as it is. */
  wholeGitDirectory?: boolean;
}

const MAX_CONFIG_BYTES = 1024 * 1024;
/** Deeper includes are refused by Git itself (its own limit is 10). */
const MAX_INCLUDE_DEPTH = 10;
/** Links followed to reach an included file; the kernel stops at 40 too. */
const MAX_LINKS = 40;
/** Levels below `.git/modules`: submodule names may hold slashes, and submodules nest. */
const MAX_MODULE_DEPTH = 16;

class Unlockable extends Error {}

function statOf(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/**
 * Names the exact files a lock covers. Git changes its settings by renaming a new file over the old one; done on the host,
 * that drops the mount inside a sandbox already running, so a long-lived one is only locked while this stays the same.
 */
export function gitSettingsIdentity(workspace: string, options: GitSettingsLockOptions = {}): string {
  const lock = gitSettingsLock(workspace, options);
  if (lock.refusal) return lock.refusal;
  return JSON.stringify([...lock.pins, ...lock.readOnly].map((file) => {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return [file, stat ? `${stat.dev}:${stat.ino}` : "missing"];
  }));
}

/**
 * The paths that keep Git's settings for `workspace` read-only. A place Git would read that is still empty (the
 * configuration file, the hooks directory) is created empty, and the pointer to another repository's settings
 * (`commondir`) is created naming this one. That changes nothing for Git, and lets each be held.
 */
export function gitSettingsLock(workspace: string, options: GitSettingsLockOptions = {}): GitSettingsLock {
  rememberRepositoryPresence(workspace);
  const gitDir = path.join(workspace, ".git");
  const readOnly = new Set<string>();
  const reserve = (file: string, create: (file: string) => void): void => {
    if (!options.wholeGitDirectory && !statOf(file)) create(file);
  };
  const emptyFile = (file: string) => fs.writeFileSync(file, "", { flag: "wx" });
  const lockDirectory = (dir: string, advice = ""): void => {
    const stat = statOf(dir);
    if (!stat && options.wholeGitDirectory) return;
    if (!stat?.isDirectory()) throw new Unlockable(`${dir} is a link or a file${advice}`);
    readOnly.add(dir);
  };

  /**
   * Where an included path leads, as a path below `workspace`, or undefined when that is outside it. A link inside the
   * workspace on the way is refused: a command could point it somewhere else.
   */
  const inWorkspaceTarget = (target: string): string | undefined => {
    // `native`: the name as the disk spells it, which matters where upper and lower case are the same file.
    const realWorkspace = fs.realpathSync.native(workspace);
    const isInside = (file: string) => file.startsWith(realWorkspace + path.sep);
    let real = path.parse(target).root;
    let links = 0;
    const parts = target.split(path.sep).filter(Boolean);
    while (parts.length > 0) {
      const part = parts.shift()!;
      if (part === ".") continue;
      const next = part === ".." ? path.dirname(real) : path.join(real, part);
      if (part === ".." || statOf(next)?.isSymbolicLink() !== true) { real = next; continue; }
      if (isInside(path.join(fs.realpathSync.native(real), part))) throw new Unlockable(`${target} is reached through the link ${next}`);
      if (++links > MAX_LINKS) throw new Unlockable(`${target} is reached through too many links`);
      const link = fs.readlinkSync(next);
      parts.unshift(...link.split(path.sep).filter(Boolean));
      if (path.isAbsolute(link)) real = path.parse(link).root;
    }
    if (statOf(real)) real = fs.realpathSync.native(real);
    return isInside(real) ? path.join(workspace, path.relative(realWorkspace, real)) : undefined;
  };

  const lockFile = (file: string): string | undefined => {
    const stat = statOf(file);
    if (!stat) return undefined;
    if (!stat.isFile()) throw new Unlockable(`${file} is not a plain file`);
    readOnly.add(file);
    const text = readSmallFile(file, MAX_CONFIG_BYTES);
    if (text === undefined) throw new Unlockable(`${file} could not be read`);
    return text;
  };

  /** Files a configuration includes count as configuration, whatever condition the include carries. */
  const lockConfig = (file: string, depth = 0): string | undefined => {
    const text = lockFile(file);
    if (text === undefined || !/\[\s*include/i.test(text)) return text;
    if (depth >= MAX_INCLUDE_DEPTH) throw new Unlockable(`${file} is included too deeply`);
    let listed = "";
    try {
      listed = execFileSync("git", ["config", "--file", file, "--no-includes", "--type=path", "-z", "--get-regexp", "^include(if\\..*)?\\.path$"],
        { cwd: path.parse(file).root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 });
    } catch (error) {
      if ((error as { status?: number }).status !== 1) throw new Unlockable(`the files ${file} includes could not be listed`); // 1: no such key
    }
    for (const entry of listed.split("\0")) {
      const at = entry.indexOf("\n");
      if (at < 0) continue;
      const value = entry.slice(at + 1);
      const target = inWorkspaceTarget(path.isAbsolute(value) ? value : `${path.dirname(file)}${path.sep}${value}`);
      if (target === undefined || readOnly.has(target)) continue;
      if (lockConfig(target, depth + 1) === undefined) throw new Unlockable(`${file} includes ${target}, which does not exist, so a command could create it`);
    }
    return text;
  };

  const lockRepository = (dir: string): void => {
    // Git reads its settings from the directory this names. In place, and naming the repository itself, it changes nothing.
    const redirect = path.join(dir, "commondir");
    reserve(redirect, (file) => {
      const written = `${file}.${process.pid}.tmp`; // renamed into place: Git stops when it reads the file still empty
      fs.rmSync(written, { force: true }); // a command can leave a link there: never write through it
      fs.writeFileSync(written, ".\n", { flag: "wx" });
      fs.renameSync(written, file);
    });
    if (lockFile(redirect) !== undefined && redirectReason(dir)) throw new Unlockable(`${redirect} makes Git read its settings from another place. Git does not create it there; delete it`);
    const configFile = path.join(dir, "config");
    reserve(configFile, emptyFile);
    // Per-worktree configuration is only read when the extension is on.
    const perWorktree = /worktreeconfig/i.test(lockConfig(configFile) ?? "");
    const worktreeConfig = path.join(dir, "config.worktree");
    if (perWorktree) reserve(worktreeConfig, emptyFile);
    lockConfig(worktreeConfig);
    const hooks = path.join(dir, "hooks");
    reserve(hooks, fs.mkdirSync);
    lockDirectory(hooks, "; to keep hooks in the repository, set core.hooksPath to that directory instead");
    // The operator's other linked worktrees reach their configuration through the pointers in here. With the extension
    // on, each entry can also hold configuration of its own, so the whole registry is held.
    const registry = path.join(dir, "worktrees");
    if (perWorktree) reserve(registry, fs.mkdirSync);
    if (!statOf(registry)) return;
    if (perWorktree) lockDirectory(registry);
    if (!statOf(registry)!.isDirectory()) throw new Unlockable(`${registry} is a link or a file`);
    for (const entry of fs.readdirSync(registry, { withFileTypes: true })) {
      const admin = path.join(registry, entry.name);
      if (entry.isSymbolicLink()) throw new Unlockable(`${admin} is a link`);
      if (!entry.isDirectory()) continue;
      for (const pointer of ["commondir", "gitdir"]) lockFile(path.join(admin, pointer));
      lockConfig(path.join(admin, "config.worktree"));
    }
  };

  /** Submodules' Git directories (`.git/modules/<name>`, nested ones below their parent's own `modules`). */
  const lockModules = (dir: string, depth: number): void => {
    const stat = statOf(dir);
    if (!stat) return;
    if (!stat.isDirectory()) throw new Unlockable(`${dir} is a link or a file`);
    if (depth > MAX_MODULE_DEPTH) throw new Unlockable(`submodules are nested too deeply below ${dir}`);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Unlockable(`${child} is a link`);
      if (!entry.isDirectory()) continue;
      const head = statOf(path.join(child, "HEAD"));
      if (head && !head.isDirectory()) {
        lockRepository(child);
        lockModules(path.join(child, "modules"), depth + 1);
      } else {
        lockModules(child, depth + 1);
      }
    }
  };

  const locked = (): GitSettingsLock => {
    const pins = new Set<string>();
    for (const file of readOnly) for (let dir = path.dirname(file); dir !== workspace; dir = path.dirname(dir)) pins.add(dir);
    // One that is read-only itself, or lies in a directory that is, must not be mounted writable again.
    for (const pin of pins) for (let dir = pin; dir !== workspace; dir = path.dirname(dir)) if (readOnly.has(dir)) pins.delete(pin);
    return { readOnly: [...readOnly], pins: [...pins].sort((a, b) => a.length - b.length) };
  };

  try {
    pinHostGit(workspace);
    const stat = statOf(gitDir);
    if (!stat) return { readOnly: [], pins: [] };
    if (stat.isFile()) {
      // A linked worktree or a submodule checkout: the pointer decides which repository Git reads.
      readOnly.add(gitDir);
      return locked();
    }
    if (!stat.isDirectory()) throw new Unlockable(`${gitDir} is a link`);
    if (!statOf(path.join(gitDir, "HEAD"))) return { readOnly: [], pins: [] }; // not a repository
    if (options.wholeGitDirectory) readOnly.add(gitDir);
    lockRepository(gitDir);
    lockModules(path.join(gitDir, "modules"), 0);
    return locked();
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).replace(/[\r\n\x00-\x1f\x7f]/g, " ").slice(0, 300);
    return { readOnly: [], pins: [], refusal: `The repository's Git settings could not be made read-only for the sandbox: ${reason}. A sandboxed command could otherwise make Git run a program outside it.` };
  }
}

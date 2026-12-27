/**
 * What a sandboxed command may read but not change in the workspace's own repository. Git runs programs that a
 * repository's configuration and hooks name, and the host runs Git there (Nexus's status and commits, the operator's own
 * commands), so a command that could write those files could run a program outside its sandbox. Everything else in `.git`
 * (the index, objects, refs, HEAD) stays writable: a command can still stage, commit and switch branches.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { readSmallFile, rememberRepositoryPresence } from "./checkout_trust.js";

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

const MAX_CONFIG_BYTES = 1024 * 1024;
/** Deeper includes are refused by Git itself (its own limit is 10). */
const MAX_INCLUDE_DEPTH = 10;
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
export function gitSettingsIdentity(workspace: string): string {
  const lock = gitSettingsLock(workspace);
  if (lock.refusal) return lock.refusal;
  return JSON.stringify([...lock.pins, ...lock.readOnly].map((file) => {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return [file, stat ? `${stat.dev}:${stat.ino}` : "missing"];
  }));
}

/** The paths that keep Git's settings for `workspace` read-only. Missing hook directories are created, empty. */
export function gitSettingsLock(workspace: string): GitSettingsLock {
  rememberRepositoryPresence(workspace);
  const gitDir = path.join(workspace, ".git");
  const readOnly = new Set<string>();
  const inWorkspace = (file: string) => {
    const relative = path.relative(workspace, file);
    return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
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
      const target = path.resolve(path.dirname(file), entry.slice(at + 1));
      if (!inWorkspace(target) || readOnly.has(target)) continue;
      if (lockConfig(target, depth + 1) === undefined) throw new Unlockable(`${file} includes ${target}, which does not exist, so a command could create it`);
    }
    return text;
  };

  const lockRepository = (dir: string): void => {
    const config = lockConfig(path.join(dir, "config"));
    // Only read when the extension is on; an empty file then holds the place and changes nothing.
    const worktreeConfig = path.join(dir, "config.worktree");
    if (config !== undefined && /worktreeconfig/i.test(config) && !statOf(worktreeConfig)) fs.writeFileSync(worktreeConfig, "", { flag: "wx" });
    lockConfig(worktreeConfig);
    const hooks = path.join(dir, "hooks");
    if (!statOf(hooks)) fs.mkdirSync(hooks);
    if (!statOf(hooks)!.isDirectory()) throw new Unlockable(`${hooks} is a link or a file; to keep hooks in the repository, set core.hooksPath to that directory instead`);
    readOnly.add(hooks);
  };

  /** Submodules' Git directories (`.git/modules/<name>`, nested ones below their parent's own `modules`). */
  const lockModules = (dir: string, depth: number): void => {
    if (statOf(dir)?.isDirectory() !== true) return;
    if (depth > MAX_MODULE_DEPTH) throw new Unlockable(`submodules are nested too deeply below ${dir}`);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      if (statOf(path.join(child, "HEAD")) && statOf(path.join(child, "config"))) {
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
    return { readOnly: [...readOnly], pins: [...pins].sort((a, b) => a.length - b.length) };
  };

  try {
    const stat = statOf(gitDir);
    if (!stat) return { readOnly: [], pins: [] };
    if (stat.isFile()) {
      // A linked worktree or a submodule checkout: the pointer decides which repository Git reads.
      readOnly.add(gitDir);
      return locked();
    }
    if (!stat.isDirectory()) throw new Unlockable(`${gitDir} is a link`);
    if (!statOf(path.join(gitDir, "HEAD"))) return { readOnly: [], pins: [] }; // not a repository
    lockRepository(gitDir);
    lockModules(path.join(gitDir, "modules"), 0);
    // The operator's other linked worktrees reach their configuration through these pointers.
    const registry = path.join(gitDir, "worktrees");
    if (statOf(registry)?.isDirectory()) {
      for (const name of fs.readdirSync(registry)) {
        for (const pointer of ["commondir", "gitdir"]) lockFile(path.join(registry, name, pointer));
        lockConfig(path.join(registry, name, "config.worktree"));
      }
    }
    return locked();
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).replace(/[\r\n\x00-\x1f\x7f]/g, " ").slice(0, 300);
    return { readOnly: [], pins: [], refusal: `The repository's Git settings could not be made read-only for the sandbox: ${reason}. A sandboxed command could otherwise make Git run a program outside it.` };
  }
}

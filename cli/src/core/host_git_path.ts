/**
 * Which `git` the host runs once sandboxed commands can write the workspace. PATH may name directories inside it (an
 * activated virtual environment, `node_modules/.bin`), where a command could leave a program of its own called `git`.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveStateRoot } from "./retention.js";

/** Git, and the programs an operator's own settings commonly make Git start by name. */
const PINNED_PROGRAMS = ["git", "git-lfs", "ssh", "gpg"];

function isWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function realOrSame(file: string): string {
  try { return fs.realpathSync(file); } catch { return file; }
}

/**
 * When PATH leads into `workspace` (or is relative), puts a directory first that holds links to the programs found
 * elsewhere on PATH. It lies in the state directory, which the sandbox hides. Every other program is found as before.
 * Throws when there is no `git` outside the workspace, because the host would then run whatever a command puts there.
 */
export function pinHostGit(workspace: string): void {
  const entries = (process.env.PATH ?? "").split(path.delimiter);
  const roots = [path.resolve(workspace), realOrSame(path.resolve(workspace))];
  const outside = (file: string) => !roots.some((root) => isWithin(root, file));
  const trusted = (dir: string) => path.isAbsolute(dir) && outside(path.resolve(dir)) && outside(realOrSame(path.resolve(dir)));
  if (entries.every(trusted)) return;
  const pinned = path.join(path.resolve(resolveStateRoot({})), "host-bin");
  const searched = entries.filter((dir) => trusted(dir) && !isWithin(pinned, dir));
  const find = (name: string): string | undefined => {
    for (const dir of searched) {
      const file = path.join(dir, name);
      try {
        fs.accessSync(file, fs.constants.X_OK);
        if (fs.statSync(file).isFile() && outside(fs.realpathSync(file))) return file;
      } catch { /* not here: the next directory */ }
    }
    return undefined;
  };
  if (find("git") === undefined) throw new Error("PATH has a directory inside the workspace and no git outside it");
  const programs = PINNED_PROGRAMS.map((name) => [name, find(name)] as const).filter((entry): entry is readonly [string, string] => entry[1] !== undefined);
  const key = createHash("sha256").update(JSON.stringify(programs)).digest("hex").slice(0, 16);
  const directory = path.join(pinned, key);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const [name, target] of programs) {
    const link = path.join(directory, name);
    try {
      fs.symlinkSync(target, link);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || fs.readlinkSync(link) !== target) throw error;
    }
  }
  if (entries[0] !== directory) process.env.PATH = [directory, ...entries.filter((dir) => !isWithin(pinned, dir))].join(path.delimiter);
}

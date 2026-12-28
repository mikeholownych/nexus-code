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

function isExecutable(file: string): boolean {
  try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; }
}

const MAX_LINKS = 40;

/**
 * Whether `file` lies in one of `roots`, or is reached through a link that does: a command could point that elsewhere.
 * Pass the path as written: joining or resolving it first would drop a `..` that the kernel applies after a link.
 */
function leadsInto(roots: readonly string[], file: string): boolean {
  let real = path.parse(file).root;
  const parts = file.slice(real.length).split(path.sep);
  for (let links = 0; parts.length > 0;) {
    const next = path.join(real, parts.shift()!);
    if (roots.some((root) => isWithin(root, next))) return true;
    let target: string;
    try { target = fs.readlinkSync(next); } catch { real = next; continue; } // not a link
    if (++links > MAX_LINKS) return true;
    if (path.isAbsolute(target)) real = path.parse(target).root;
    parts.unshift(...target.slice(path.isAbsolute(target) ? real.length : 0).split(path.sep));
  }
  return false;
}

/** Every workspace sandboxed commands could write since this process started: a program left in an earlier one is no better. */
const writableRoots = new Set<string>();

/**
 * When PATH, or a program below on it, leads into `workspace` or one used before it (or PATH is relative), puts a directory first that holds a
 * script for each program found elsewhere on PATH, and for one found nowhere else a stand-in that fails: a command could
 * add it to the workspace later. They are files, not links, because an upgrade refuses to back up a link.
 * It lies in the state directory, which the sandbox hides. Every other program is found as before.
 * Throws when there is no `git` outside those workspaces, because the host would then run whatever a command puts there.
 */
export function pinHostGit(workspace: string): void {
  const entries = (process.env.PATH ?? "").split(path.delimiter);
  for (const root of [path.resolve(workspace), realOrSame(path.resolve(workspace))]) writableRoots.add(root);
  const roots = [...writableRoots];
  const trusted = (dir: string) => path.isAbsolute(dir) && !leadsInto(roots, dir);
  const trustedProgram = (dir: string, name: string) => !leadsInto(roots, dir + path.sep + name);
  if (entries.every((dir) => trusted(dir) && PINNED_PROGRAMS.every((name) => trustedProgram(dir, name)))) return;
  const pinned = path.join(path.resolve(resolveStateRoot({})), "host-bin");
  const searched = entries.filter((dir) => trusted(dir) && !isWithin(pinned, dir));
  const find = (name: string): string | undefined => {
    for (const dir of searched) {
      const file = dir + path.sep + name;
      try {
        fs.accessSync(file, fs.constants.X_OK);
        if (fs.statSync(file).isFile() && trustedProgram(dir, name)) return file;
      } catch { /* not here: the next directory */ }
    }
    return undefined;
  };
  if (find("git") === undefined) throw new Error("PATH leads into the workspace and has no git outside it");
  const programs = PINNED_PROGRAMS.map((name) => [name, find(name)] as const);
  const key = createHash("sha256").update(JSON.stringify(programs)).digest("hex").slice(0, 16);
  const directory = path.join(pinned, key);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const [name, target] of programs) {
    const file = path.join(directory, name);
    const text = target === undefined
      ? `#!/bin/sh\necho "nexus: ${name} is not installed outside the workspace" >&2\nexit 127\n`
      : `#!/bin/sh\nexec '${target.replaceAll("'", "'\\''")}' "$@"\n`;
    if (!isExecutable(file) || fs.readFileSync(file, "utf8") !== text) {
      const written = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(written, text, { mode: 0o700 });
      fs.renameSync(written, file);
    }
    if (!isExecutable(file)) throw new Error(`${file} cannot be run, so ${name} could come from the workspace`);
  }
  if (entries[0] !== directory) process.env.PATH = [directory, ...entries.filter((dir) => !isWithin(pinned, dir))].join(path.delimiter);
}

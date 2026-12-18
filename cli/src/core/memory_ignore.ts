/** DM1 policy only. The authorized writer owns locking, approval and publication. */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { ancestryProblem, openVerified } from "../safe_fs.js";

const begin = "# BEGIN Nexus memory v1";
const end = "# END Nexus memory v1";
const block = [begin, "/memory/*", "!/memory/facts.jsonl", "/memory/working_state.json",
  "/memory/sessions/", "/memory/archive/", end];
const exceptions = ["!/.gitignore", "!/memory/"];
const rootRules = ["/.nexus/*", "!/.nexus/.gitignore", "!/.nexus/memory/",
  "/.nexus/memory/*", "!/.nexus/memory/facts.jsonl"];
const shareable = [".nexus/.gitignore", ".nexus/memory/facts.jsonl"];
const privatePaths = [".nexus/__probe__", ".nexus/tasks/task.json", ".nexus/flights/log",
  ".nexus/worktrees/state", ".nexus/memory/working_state.json", ".nexus/memory/sessions/probe.json",
  ".nexus/memory/archive/evicted.jsonl", ".nexus/memory/__probe__"];

function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw new Error("MEMORY_IGNORE_UNSAFE");
}

function newline(source: string): string {
  requireSafe(Buffer.byteLength(source) <= 65536 && !/\0|\r(?!\n)/.test(source));
  return source.match(/\r?\n/)?.[0] ?? "\n";
}

function append(source: string, lines: string[], eol: string): string {
  const next = source + (source && !source.endsWith("\n") ? eol : "") + lines.join(eol) + eol;
  requireSafe(Buffer.byteLength(next) <= 65536);
  return next;
}

/** Preserve unrelated bytes. The wildcard protects siblings even without a root rule. */
export function previewMemoryIgnore(source: string): string {
  const eol = newline(source);
  const lines = source.split(/(?<=\n)/);
  const markers = lines.filter(line => /^\s*#\s*(?:begin|end)\s+nexus\s+memory/i.test(line));
  if (markers.length) {
    requireSafe(markers.length === 2 && markers[0].replace(/\r?\n$/, "") === begin &&
      markers[1].replace(/\r?\n$/, "") === end);
    const start = lines.indexOf(markers[0]);
    const stop = lines.indexOf(markers[1]);
    // Do not move later rules ahead of the owned block or silently override them.
    requireSafe(lines.slice(stop + 1).every(line => /^(?:#|\s*$)/.test(line)));
    const before = lines.slice(0, start).join("");
    const after = lines.slice(stop + 1).join("");
    const updated = withBlock(before, eol) + after;
    requireSafe(Buffer.byteLength(updated) <= 65536);
    return updated;
  }
  return withBlock(source, eol);
}

function withBlock(source: string, eol: string): string {
  const rules = source.split(/\r?\n/).filter(line => line && !line.startsWith("#"));
  const prefix = ["*", ...exceptions];
  const missing = rules.slice(-3).join("\n") === prefix.join("\n") ? [] :
    rules.at(-1) === "*" ? exceptions : prefix;
  return append(source, [...missing, ...block], eol);
}

/** Only the exact protective suffix exempts an existing workspace from legacy blanket exclusion. */
export function hasMemoryIgnore(source: string): boolean {
  if (!source.includes(begin)) return false;
  try {
    return previewMemoryIgnore(source) === source;
  } catch {
    return false;
  }
}

/** Preview only. A legacy info/exclude entry may independently exclude the ancestor. */
export function previewMemoryRoot(source: string, reopenAncestor: boolean): string {
  const eol = newline(source);
  const lines = source.split(/(?<=\n)/);
  const matches = lines.filter(line => /^\/?\.nexus\/\r?\n?$/.test(line));
  requireSafe(matches.length <= 1);
  const rules = [...(reopenAncestor ? ["!/.nexus/"] : []), ...rootRules];
  if (!matches.length) {
    const existing = eol + source + (source.endsWith("\n") ? "" : eol);
    if (existing.includes(eol + rules.join(eol) + eol)) return source;
    requireSafe(reopenAncestor);
    return append(source, rules, eol);
  }
  if (matches[0].startsWith(".")) rules.unshift("**/*/.nexus/");
  lines[lines.indexOf(matches[0])] = rules.join(eol) + (matches[0].endsWith("\n") ? eol : "");
  const next = lines.join("");
  requireSafe(Buffer.byteLength(next) <= 65536);
  return next;
}

/** Run the same worktree, index and filesystem checks before and after publication. */
function checkedWorktree(workspace: string) {
  const root = fs.realpathSync(workspace);
  requireSafe(root === path.resolve(workspace) && typeof process.getuid === "function");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (args: string[], input?: string) => {
    const result = spawnSync("git", ["-c", "core.fsmonitor=false", "--no-optional-locks", ...args],
      { cwd: root, env, input, stdio: ["pipe", "pipe", "ignore"], maxBuffer: 65536 });
    // check-ignore returns 1 when no path matched, even with --non-matching records.
    requireSafe(!result.error && (result.status === 0 || (args[0] === "check-ignore" && result.status === 1)));
    return result.stdout.toString("utf8");
  };
  requireSafe(git(["rev-parse", "--show-toplevel"]) === root + "\n");
  for (const name of [".gitignore", ...shareable, ...privatePaths]) {
    const file = path.join(root, name);
    requireSafe(!ancestryProblem(root, file));
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    requireSafe(!stat || (stat.isFile() && stat.nlink === 1));
  }
  // A deeper rule can override the reviewed parent for individual runtime filenames.
  requireSafe(!fs.lstatSync(path.join(root, ".nexus/memory/.gitignore"), { throwIfNoEntry: false }));
  const tracked = git(["ls-files", "-z", "--", ":(icase).nexus/memory"]).split("\0");
  requireSafe(tracked.every(name => !name || name === shareable[1]));
  return { root, git };
}

/** A matching nested wildcard can hide both files without excluding the directory itself. */
export function memoryAncestorExcluded(workspace: string): boolean {
  const { root, git } = checkedWorktree(workspace);
  // Without a trailing slash, Git cannot identify an absent path as a directory.
  // With one, a child-only wildcard can match the empty suffix. Check both
  // the ancestor and the shareable file so such a wildcard cannot mask an exception.
  const dir = fs.existsSync(path.join(root, ".nexus")) ? ".nexus" : ".nexus/";
  const fields = git(["check-ignore", "--no-index", "-z", "-v", "--stdin", "--non-matching"],
    dir + "\0" + shareable[0] + "\0").split("\0");
  requireSafe(fields.length === 9 && fields[3] === dir && fields[7] === shareable[0]);
  return fields[2] !== "" && !fields[2].startsWith("!") &&
    fields[0] === fields[4] && fields[1] === fields[5];
}

/** Check the selected worktree, including tracked-but-deleted entries. Never change Git metadata. */
export function verifyMemoryIgnore(workspace: string): void {
  try {
    const { root, git } = checkedWorktree(workspace);
    const fd = openVerified(root, path.join(root, shareable[0]), "file", undefined, { nonBlocking: true });
    try {
      const buf = Buffer.alloc(65537);
      const stat = fs.fstatSync(fd);
      requireSafe(stat.isFile() && stat.nlink === 1 && stat.size < buf.length);
      const read = fs.readSync(fd, buf);
      requireSafe(read === stat.size && hasMemoryIgnore(new TextDecoder("utf-8", {
        fatal: true, ignoreBOM: true,
      }).decode(buf.subarray(0, read))));
    } finally {
      fs.closeSync(fd);
    }
    const probes = [...shareable, ...privatePaths];
    const fields = git(["check-ignore", "--no-index", "-v", "-z", "--stdin", "--non-matching"],
      probes.join("\0") + "\0").split("\0");
    requireSafe(fields.length === 4 * probes.length + 1);
    for (const [i, name] of probes.entries()) {
      const pattern = fields[4 * i + 2];
      const ignored = pattern !== "" && !pattern.startsWith("!");
      requireSafe(fields[4 * i + 3] === name && ignored === privatePaths.includes(name));
    }
  } catch {
    throw new Error("MEMORY_IGNORE_UNSAFE");
  }
}

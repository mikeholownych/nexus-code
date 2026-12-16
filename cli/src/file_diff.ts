/**
 * Per-operation file diffs: the content of a file just before a file-edit tool ran and just after it succeeded.
 * Diffing the operation's own before/after (never `git diff`) keeps changes that were already in the working tree
 * out of what is attributed to the agent.
 */
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** Files larger than this are not snapshotted; the change is reported without line detail. */
export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
/** Above this many lines on either side the diff falls back to a whole-file replacement hunk. */
const MAX_DIFF_LINES = 20_000;
/** Includes the working frontier and every saved frontier used to backtrack. */
const MAX_TRACE_BYTES = 8 * 1024 * 1024;
const CONTEXT = 3;

export type FileSnapshot =
  | { state: "absent" }
  | { state: "text"; content: string }
  | { state: "unreadable"; reason: string; bytes?: number; sha256?: string };

/** Tools whose successful result changes exactly the file named by their `path` argument. */
export const FILE_EDIT_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file", "patch_file", "delete_file"]);

export function editTarget(tool: string, args: Record<string, any>, workspace: string): string | undefined {
  if (!FILE_EDIT_TOOLS.has(tool)) return undefined;
  const raw = args.path ?? args.file_path ?? args.target_file;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  return path.resolve(workspace, raw);
}

export function snapshot(file: string): FileSnapshot {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { state: "unreadable", reason: "not a regular file" };
    if (stat.size > MAX_SNAPSHOT_BYTES) return { state: "unreadable", reason: `larger than ${MAX_SNAPSHOT_BYTES} bytes` };
    const buffer = fs.readFileSync(file);
    if (buffer.includes(0) || !isUtf8(buffer)) {
      return {
        state: "unreadable", reason: "binary content", bytes: buffer.length,
        sha256: createHash("sha256").update(buffer).digest("hex"),
      };
    }
    return { state: "text", content: buffer.toString("utf8") };
  } catch (err: any) {
    if (err?.code === "ENOENT") return { state: "absent" };
    return { state: "unreadable", reason: err?.code ?? "unreadable" };
  }
}

export interface FileChange {
  kind: "added" | "modified" | "deleted";
  added: number;
  removed: number;
  /** Number of hunks in `diff`. */
  hunks?: number;
  /** Unified diff of the operation (headers `--- a/` `+++ b/`), or empty when line detail is unavailable. */
  diff: string;
  /** Why there is no line detail, when there is none. */
  note?: string;
}

/** The change one operation made, or undefined when the file is byte-identical before and after. */
export function describeChange(displayPath: string, before: FileSnapshot, after: FileSnapshot): FileChange | undefined {
  if (before.state === "absent" && after.state === "absent") return undefined;
  if (before.state === "text" && after.state === "text" && before.content === after.content) return undefined;
  if (before.state === "unreadable" && after.state === "unreadable" &&
      before.sha256 && before.sha256 === after.sha256) return undefined;
  const kind: FileChange["kind"] = before.state === "absent" ? "added" : after.state === "absent" ? "deleted" : "modified";
  if (before.state === "unreadable" || after.state === "unreadable") {
    const reason = before.state === "unreadable" ? before.reason : (after as { reason: string }).reason;
    return { kind, added: 0, removed: 0, diff: "", note: `no line detail: ${reason}` };
  }
  const oldText = before.state === "text" ? before.content : "";
  const newText = after.state === "text" ? after.content : "";
  return unifiedDiff(displayPath, oldText, newText, kind);
}

/**
 * Lines compared by the diff. A last line without a final newline is kept distinct from the same text with one (the
 * sentinel never occurs in text), so adding or removing only the final newline is a change, as in git.
 */
const NO_EOL = "\u0000no-eol";

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  else lines[lines.length - 1] += NO_EOL;
  return lines;
}

type Op = { kind: " " | "-" | "+"; line: string };

/** A diff row for `op`, followed by git's marker when its line is the last one of a file without a final newline. */
function opRows(op: Op): string[] {
  if (!op.line.endsWith(NO_EOL)) return [`${op.kind}${op.line}`];
  return [`${op.kind}${op.line.slice(0, -NO_EOL.length)}`, "\\ No newline at end of file"];
}

/** Myers O(ND) shortest edit script over lines. */
function diffLines(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const replacement = (): Op[] => [
    ...a.map((line) => ({ kind: "-" as const, line })),
    ...b.map((line) => ({ kind: "+" as const, line })),
  ];
  if (n > MAX_DIFF_LINES || m > MAX_DIFF_LINES) return replacement();
  const max = n + m;
  const offset = max;
  const width = 2 * max + 2;
  const frontiers = Math.floor(MAX_TRACE_BYTES / (width * Int32Array.BYTES_PER_ELEMENT));
  // Even an optimal script needs at least |n-m| edits, plus the initial
  // snapshot and the live frontier. Avoid allocating a doomed trace.
  if (Math.abs(n - m) + 2 > frontiers) return replacement();
  const v = new Int32Array(width);
  const trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    if (trace.length + 2 > frontiers) return replacement();
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }
  // Backtrack through the saved frontiers.
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const frontier = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && frontier[offset + k - 1] < frontier[offset + k + 1]) ? k + 1 : k - 1;
    const prevX = frontier[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ kind: " ", line: a[x - 1] });
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) ops.push({ kind: "+", line: b[y - 1] });
      else ops.push({ kind: "-", line: a[x - 1] });
    }
    x = prevX;
    y = prevY;
  }
  return ops.reverse();
}

export function unifiedDiff(displayPath: string, oldText: string, newText: string, kind: FileChange["kind"] = "modified"): FileChange {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const ops = diffLines(a, b);
  const added = ops.filter((op) => op.kind === "+").length;
  const removed = ops.filter((op) => op.kind === "-").length;
  const header = [
    kind === "added" ? "--- /dev/null" : `--- a/${displayPath}`,
    kind === "deleted" ? "+++ /dev/null" : `+++ b/${displayPath}`,
  ];
  const hunks: string[] = [];
  let hunkCount = 0;
  let i = 0;
  // Line numbers before each op.
  const oldNo: number[] = [];
  const newNo: number[] = [];
  let o = 1;
  let nn = 1;
  for (const op of ops) {
    oldNo.push(o);
    newNo.push(nn);
    if (op.kind !== "+") o++;
    if (op.kind !== "-") nn++;
  }
  while (i < ops.length) {
    if (ops[i].kind === " ") {
      i++;
      continue;
    }
    let start = Math.max(0, i - CONTEXT);
    let end = i;
    // Extend while changes are within 2*CONTEXT of each other.
    while (end < ops.length) {
      if (ops[end].kind !== " ") {
        end++;
        continue;
      }
      let run = 0;
      while (end + run < ops.length && ops[end + run].kind === " ") run++;
      if (end + run >= ops.length || run > CONTEXT * 2) {
        end = Math.min(ops.length, end + Math.min(run, CONTEXT));
        break;
      }
      end += run;
    }
    const slice = ops.slice(start, end);
    const oldCount = slice.filter((op) => op.kind !== "+").length;
    const newCount = slice.filter((op) => op.kind !== "-").length;
    const oldStart = oldCount === 0 ? oldNo[start] - 1 : oldNo[start];
    const newStart = newCount === 0 ? newNo[start] - 1 : newNo[start];
    hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) hunks.push(...opRows(op));
    hunkCount++;
    i = end;
    start = end;
  }
  return { kind, added, removed, hunks: hunkCount, diff: hunks.length ? [...header, ...hunks].join("\n") : "" };
}

/** Changed and context lines of a unified diff: what "N more lines" counts (headers and markers are not lines). */
export function countDiffLines(diff: string): number {
  let count = 0;
  let inHunk = false;
  for (const line of diff ? diff.split("\n") : []) {
    if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && (line[0] === " " || line[0] === "+" || line[0] === "-")) count++;
  }
  return count;
}

/** At most `maxLines` lines / `maxChars` characters of a diff, and whether it was cut. */
export function previewDiff(diff: string, maxLines = 40, maxChars = 6000): { preview: string; truncated: boolean; totalLines: number } {
  const lines = diff ? diff.split("\n") : [];
  let out = "";
  let count = 0;
  for (const line of lines) {
    if (count >= maxLines || out.length + line.length + 1 > maxChars) break;
    out += (count ? "\n" : "") + line;
    count++;
  }
  return { preview: out, truncated: count < lines.length, totalLines: lines.length };
}

/**
 * File content made safe to print without losing what it says: C0 controls (except tab and newline) become their
 * Unicode control pictures (ESC is `␛`, CR is `␍`), DEL becomes `␡`, and C1 controls and bidirectional overrides
 * (which reorder what a terminal shows) become `<U+XXXX>`. A terminal never receives a control sequence from a diff.
 */
export function visibleControls(text: string): string {
  // Node's TAP reporter serializes controls in test names as literal `\\u001b` and `\\r` text on some runtimes. Make
  // those visible too, so captured verifier output cannot smuggle terminal-control spellings through as evidence.
  const escaped = text.replace(/\\u([0-9a-f]{4})|\\r/gi, (match, hex: string | undefined) => {
    if (hex === undefined) return "<CR>";
    const code = Number.parseInt(hex, 16);
    return /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(String.fromCharCode(code))
      ? `<U+${hex.toUpperCase()}>`
      : match;
  });
  return escaped.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => {
    const code = c.charCodeAt(0);
    if (code < 0x20) return String.fromCharCode(0x2400 + code);
    if (code === 0x7f) return "\u2421";
    return `<U+${code.toString(16).toUpperCase().padStart(4, "0")}>`;
  });
}

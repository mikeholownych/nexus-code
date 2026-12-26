/** Durable, workspace-bound hunk review and guarded reversal. */
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { trustedGitArgs } from "../git.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { computeCandidateIdentitySync } from "./candidate.js";
import { captureGitStateFingerprint } from "./git_coordination.js";
import { acquireFileGuard, releaseFileGuard } from "./file_guard.js";
import { ensurePrivateDir, writePrivateFile } from "./durable_file.js";
import { unifiedDiff } from "../file_diff.js";
import { openVerified } from "../safe_fs.js";
import { defaultSessionsDir } from "../session.js";
import type { SessionDiffTracker } from "./session_diff.js";

const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const digest = (v: unknown) => hash(JSON.stringify(v));
const MAX_TEXT = 512 * 1024;
export interface HunkAnchor {
  id: string; session: string; candidate: string; path: string; file: string;
  before: string; after: string; context: string; index: number; patch: string;
}
interface Feedback {
  anchor: HunkAnchor; kind: "comment" | "reject"; message: string;
  state: "open" | "resolved"; at: string; resolution?: string;
}
interface Edit {
  id: string; anchor: HunkAnchor; candidate: string; index: string; head: string; branch: string | null;
  pre: string; post: string; ownedPre: string; ownedPost: string; postFile?: string; direction?: "apply" | "undo"; state: "prepared" | "applied" | "undone" | "unknown";
}
interface Journal { version: 1; workspace: string; feedback: Feedback[]; edits: Edit[]; epoch?: string; qualifiedEpoch?: string }
export interface HunkPreview { confirmationId: string; path: string; patch: string; before: string; after: string }

/** One journal per worktree: a session opened in a subdirectory shares the journal of the checkout that contains it. */
function worktreeRoot(workspace: string): string {
  for (let dir = workspace; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    if (dir === path.dirname(dir)) return workspace;
  }
}
function location(selected: string) {
  // Tracked paths are relative to the selected workspace; the journal and its guard belong to the worktree root.
  // Edits are recorded only where both are the same directory (see gitState).
  const workspace = fs.realpathSync(selected);
  const root = worktreeRoot(workspace);
  const dir = path.join(defaultSessionsDir(), "hunk-feedback");
  ensurePrivateDir(dir);
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Unsafe hunk journal directory");
  const stem = path.join(dir, hash(root));
  return { root, workspace, dir, journal: stem + ".json", lock: stem + ".lock" };
}
function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}
function readJournal(loc: ReturnType<typeof location>): Journal {
  let fd: number;
  try { fd = openVerified(loc.dir, loc.journal, "file", undefined, { nonBlocking: true }); }
  catch (error: unknown) { if (errorCode(error) === "ENOENT") return { version: 1, workspace: loc.root, feedback: [], edits: [] }; throw error; }
  try {
    const stat = fs.fstatSync(fd);
    if ((stat.mode & 0o077) || stat.size > 32 * 1024 * 1024) throw new Error("Unsafe or oversized hunk journal");
    const j = JSON.parse(fs.readFileSync(fd, "utf8")) as Journal;
    if (j.version !== 1 || j.workspace !== loc.root || !Array.isArray(j.feedback) || !Array.isArray(j.edits)) throw new Error("Invalid hunk journal");
    return j;
  } finally { fs.closeSync(fd); }
}
function save(loc: ReturnType<typeof location>, j: Journal) {
  const bytes = JSON.stringify(j);
  if (Buffer.byteLength(bytes) > 32 * 1024 * 1024) throw new Error("Hunk journal capacity exceeded");
  writePrivateFile(loc.journal, bytes, { durable: true });
}
function guarded<T>(workspace: string, fn: (loc: ReturnType<typeof location>, j: Journal) => T): T {
  const loc = location(workspace);
  const lock = acquireFileGuard(loc.lock, { label: "Workspace hunk guard", waitMs: 3000 });
  if (!lock) throw new Error("Workspace hunk guard is busy");
  try { return fn(loc, readJournal(loc)); } finally { releaseFileGuard(lock); }
}
function liveFile(root: string, rel: string, identity?: string) {
  if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).some(p => !p || p === "." || p === ".." || p === ".git")) throw new Error("Invalid hunk file path");
  const target = path.join(root, rel);
  const fd = openVerified(root, target, "file", undefined, { nonBlocking: true });
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (typeof process.getuid === "function" && st.uid !== process.getuid()) || st.size > MAX_TEXT) throw new Error("Unsupported hunk file");
    const file = `${st.dev}:${st.ino}`;
    if (identity && identity !== file) throw new Error("Hunk file identity changed");
    const bytes = fs.readFileSync(fd);
    const text = bytes.toString("utf8");
    if (bytes.includes(0) || !Buffer.from(text).equals(bytes)) throw new Error("Binary hunk refused");
    return { file, text };
  } finally { fs.closeSync(fd); }
}
function candidate(root: string) { return computeCandidateIdentitySync(root).candidateId; }
function gitState(root: string, rel: string) {
  const s = captureGitStateFingerprint(root);
  if (!s.headSha || fs.realpathSync(s.repoRoot) !== root) throw new Error("Git workspace root or HEAD is unavailable");
  try { fs.lstatSync(path.join(s.gitDir, "index.lock")); throw new Error("Git index is locked"); }
  catch (error: unknown) { if (errorCode(error) !== "ENOENT") throw error; }
  if (s.indexSha256 === null && fs.existsSync(path.join(s.gitDir, "index"))) throw new Error("Git index is unreadable");
  const ignored = spawnSync("git", [...trustedGitArgs(root), "check-ignore", "--quiet", "--", rel], { cwd: root });
  if (ignored.status !== 1) throw new Error(ignored.status === 0 ? "Ignored files are outside the candidate" : "Cannot verify candidate path");
  return { index: s.indexSha256 ?? "ABSENT", head: s.headSha, branch: s.branch };
}
interface Parsed { patch: string; old: string; next: string }
function parseHunks(before: string, after: string, name: string): Parsed[] {
  const diff = unifiedDiff(name, before, after).diff;
  const result: Parsed[] = [];
  let current: Parsed | undefined;
  let previous = "";
  for (const line of diff.split("\n").slice(2)) {
    if (line.startsWith("@@ ")) {
      if (!/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@$/.test(line)) throw new Error("Unsupported hunk header");
      current = { patch: line + "\n", old: "", next: "" };
      result.push(current);
      previous = "";
    } else if (current) {
      current.patch += line + "\n";
      if (line === "\\ No newline at end of file") {
        if (previous === " " || previous === "-") current.old = current.old.slice(0, -1);
        if (previous === " " || previous === "+") current.next = current.next.slice(0, -1);
      } else {
        const kind = line[0];
        if (![" ", "-", "+"].includes(kind)) throw new Error("Truncated hunk");
        if (kind !== "+") current.old += line.slice(1) + "\n";
        if (kind !== "-") current.next += line.slice(1) + "\n";
        previous = kind;
      }
    }
  }
  if (result.some(h => !h.patch.split("\n").some(line => line.startsWith(" "))) &&
      Math.max(before.split("\n").length, after.split("\n").length) > 20)
    throw new Error("Whole-file or truncated hunk refused");
  return result;
}
function uniqueAt(text: string, part: string): number {
  if (!part) throw new Error("Empty hunk context is ambiguous");
  const at = text.indexOf(part);
  if (at < 0 || text.indexOf(part, at + 1) >= 0) throw new Error("Hunk context is stale or ambiguous");
  // A match must cover complete lines.
  if ((at && text[at - 1] !== "\n") || (!part.endsWith("\n") && at + part.length !== text.length)) throw new Error("Hunk context overlaps an unrelated line");
  return at;
}
function reconstruct(root: string, tracker: SessionDiffTracker, rel: string) {
  const record = tracker.getRecord(rel);
  if (!record || record.path !== rel || record.unknownProvenance || record.externalInterveningEdit ||
      record.baseline.state !== "text" || record.lastAfter.state !== "text") throw new Error("Hunk requires a session-owned text modification");
  const live = liveFile(root, rel);
  const before = record.baseline.content, after = record.lastAfter.content;
  if (Buffer.byteLength(before) > MAX_TEXT || Buffer.byteLength(after) > MAX_TEXT) throw new Error("Oversized hunk");
  return { live, before, after, hunks: parseHunks(before, after, rel) };
}
/** IDs are generated from protected ledger snapshots. The client supplies only an ID and intent. */
export function listHunkFeedback(workspace: string, tracker: SessionDiffTracker) {
  return guarded(workspace, (loc, j) => {
    reconcile(loc, j);
    syncLedger(loc, tracker, j);
    let candidateId: string | undefined;
    try { candidateId = candidate(loc.workspace); } catch { /* Keep historical feedback visible when candidate capture fails. */ }
    const anchors: HunkAnchor[] = [];
    for (const rel of candidateId ? tracker.getTrackedPaths() : []) {
      try {
        const r = reconstruct(loc.workspace, tracker, rel);
        for (const [index, h] of r.hunks.entries()) {
          const base = { session: tracker.getSessionId(), candidate: candidateId!, path: rel, file: r.live.file,
            before: hash(r.before), after: hash(r.after), context: hash(h.patch), index, patch: h.patch };
          anchors.push({ ...base, id: digest(base) });
        }
      } catch { /* Unsupported files have no actionable anchors. */ }
    }
    return { anchors, feedback: j.feedback.filter(f => f.anchor.session === tracker.getSessionId())
      .map(f => ({ id: f.anchor.id, path: f.anchor.path, index: f.anchor.index, kind: f.kind, message: f.message, state: f.state, ...(f.resolution ? { resolution: f.resolution } : {}) })),
      edits: j.edits.filter(e => e.anchor.session === tracker.getSessionId()).map(e => ({ id: e.id, state: e.state, path: e.anchor.path })) };
  });
}
function resolveAnchor(root: string, tracker: SessionDiffTracker, id: string, journal: Journal, requireCandidate: boolean) {
  // Persisted feedback allows recovery even when the current candidate changed.
  const saved = journal.feedback.find(f => f.anchor.id === id && f.anchor.session === tracker.getSessionId())?.anchor;
  const candidateId = candidate(root);
  for (const rel of saved ? [saved.path] : tracker.getTrackedPaths()) {
    let r: ReturnType<typeof reconstruct>;
    try { r = reconstruct(root, tracker, rel); } catch { continue; }
    for (const [index, h] of r.hunks.entries()) {
      const base = { session: tracker.getSessionId(), candidate: saved?.candidate ?? candidateId, path: rel, file: r.live.file,
        before: hash(r.before), after: hash(r.after), context: hash(h.patch), index, patch: h.patch };
      if (digest(base) !== id) continue;
      if (requireCandidate && base.candidate !== candidateId) throw new Error("Candidate changed; refresh hunk review");
      uniqueAt(r.after, h.next);
      return { anchor: { ...base, id }, h, live: r.live };
    }
  }
  throw new Error("Hunk identity is stale or unsupported");
}
export function addHunkFeedback(workspace: string, tracker: SessionDiffTracker, id: string, kind: "comment" | "reject", message = "") {
  if (kind !== "comment" && kind !== "reject") throw new Error("Invalid hunk intent");
  if (typeof message !== "string" || message.length > 2000 || (kind === "comment" && !message.trim())) throw new Error("Invalid comment");
  return guarded(workspace, (loc, j) => {
    reconcile(loc, j);
    const { anchor } = resolveAnchor(loc.workspace, tracker, id, j, true);
    j.feedback.push({ anchor, kind, message, state: kind === "reject" ? "open" : "resolved", at: new Date().toISOString() });
    save(loc, j);
    return { ok: true, id: anchor.id, path: anchor.path, index: anchor.index, kind, message, state: kind === "reject" ? "open" : "resolved" };
  });
}
/** An operator can explicitly withdraw a request that is no longer applicable. */
export function withdrawHunkRejection(workspace: string, tracker: SessionDiffTracker, id: string, reason: string) {
  if (!reason.trim() || reason.length > 2000) throw new Error("A withdrawal reason is required");
  return guarded(workspace, (loc, j) => {
    reconcile(loc, j);
    const requests = j.feedback.filter(f => f.anchor.session === tracker.getSessionId() && f.anchor.id === id &&
      f.kind === "reject" && f.state === "open");
    if (!requests.length) throw new Error("No open rejection for this session");
    for (const f of requests) { f.state = "resolved"; f.resolution = reason; }
    save(loc, j);
    return { ok: true };
  });
}
export function previewHunkRejection(workspace: string, tracker: SessionDiffTracker, id: string): HunkPreview {
  return guarded(workspace, (loc, j) => {
    reconcile(loc, j);
    if (!j.feedback.some(f => f.anchor.id === id && f.kind === "reject" && f.state === "open")) throw new Error("No open rejection");
    const { anchor, h, live } = resolveAnchor(loc.workspace, tracker, id, j, true);
    const at = uniqueAt(live.text, h.next);
    const post = live.text.slice(0, at) + h.old + live.text.slice(at + h.next.length);
    const ownedPre = reconstruct(loc.workspace, tracker, anchor.path).after;
    const ownedAt = uniqueAt(ownedPre, h.next);
    const ownedPost = ownedPre.slice(0, ownedAt) + h.old + ownedPre.slice(ownedAt + h.next.length);
    const state = gitState(loc.workspace, anchor.path);
    const edit: Edit = { id: randomUUID(), anchor, candidate: candidate(loc.workspace), ...state,
      pre: live.text, post, ownedPre, ownedPost, state: "prepared" };
    // A preview is never a write intent. The protected preimage is durable before confirmation.
    j.edits.push(edit);
    save(loc, j);
    return { confirmationId: edit.id, path: anchor.path, patch: unifiedDiff(anchor.path, live.text, post).diff,
      before: hash(live.text), after: hash(post) };
  });
}
function reconcile(loc: ReturnType<typeof location>, j: Journal) {
  let changed = false;
  for (const edit of j.edits) {
    if (edit.state !== "unknown") continue;
    let live: string;
    try { live = liveFile(loc.root, edit.anchor.path).text; } catch { continue; }
    if (hash(live) === hash(edit.post)) {
      edit.state = "applied"; edit.postFile = liveFile(loc.root, edit.anchor.path).file;
      resolveFeedback(j, edit.anchor); changed = true;
    } else if (hash(live) === hash(edit.pre)) {
      edit.state = edit.direction === "undo" ? "undone" : "prepared";
      if (edit.direction === "undo") resolveFeedback(j, edit.anchor, "open");
      changed = true;
    }
  }
  if (changed) save(loc, j);
}
function syncLedger(loc: ReturnType<typeof location>, tracker: SessionDiffTracker, j: Journal) {
  let changed = false;
  for (const edit of j.edits) {
    if (edit.anchor.session !== tracker.getSessionId() || !["applied", "undone"].includes(edit.state)) continue;
    const record = tracker.getRecord(edit.anchor.path);
    if (record?.lastAfter.state !== "text") continue;
    const before = edit.state === "applied" ? edit.ownedPre : edit.ownedPost;
    const after = edit.state === "applied" ? edit.ownedPost : edit.ownedPre;
    if (record.lastAfter.content !== before) continue;
    tracker.recordEdit({ turnId: "hunk-review", callId: edit.id, tool: "hunk_" + edit.state,
      filePath: edit.anchor.path, before: { state: "text", content: before },
      after: { state: "text", content: after }, change: unifiedDiff(edit.anchor.path, before, after) });
    changed = true;
  }
  let currentCandidate: string | undefined;
  const current = () => currentCandidate ??= candidate(loc.workspace);
  // Carry independent open requests to the new candidate only when the complete hunk body still matches uniquely.
  for (const f of j.feedback) {
    if (f.state !== "open" || f.anchor.session !== tracker.getSessionId()) continue;
    try {
      const r = reconstruct(loc.workspace, tracker, f.anchor.path);
      const unchanged = f.anchor.after === hash(r.after);
      if (unchanged && f.anchor.candidate === current()) continue;
      const lineage = unchanged || j.edits.some(e => e.anchor.session === f.anchor.session && e.anchor.path === f.anchor.path &&
        ((e.state === "applied" && hash(e.ownedPre) === f.anchor.after && e.ownedPost === r.after) ||
         (e.state === "undone" && hash(e.ownedPost) === f.anchor.after && e.ownedPre === r.after)));
      if (!lineage) continue;
      const body = f.anchor.patch.split("\n").slice(1).join("\n");
      const matches = r.hunks.map((h, index) => ({ h, index }))
        .filter(({ h }) => h.patch.split("\n").slice(1).join("\n") === body);
      if (matches.length !== 1) continue;
      uniqueAt(r.live.text, matches[0].h.next);
      const { h, index } = matches[0];
      const base = { session: tracker.getSessionId(), candidate: current(), path: f.anchor.path,
        file: r.live.file, before: hash(r.before), after: hash(r.after), context: hash(h.patch), index, patch: h.patch };
      f.anchor = { ...base, id: digest(base) };
      changed = true;
    } catch { /* Unprovable requests remain open for operator review. */ }
  }
  if (changed) save(loc, j);
}
function resolveFeedback(j: Journal, anchor: HunkAnchor, state: "open" | "resolved" = "resolved") {
  for (const f of j.feedback) if (f.kind === "reject" && f.anchor.session === anchor.session &&
      f.anchor.path === anchor.path && f.anchor.before === anchor.before && f.anchor.after === anchor.after &&
      f.anchor.context === anchor.context) f.state = state;
}
/** Holds the workspace guard across the approved sandbox tool invocation. */
export async function applyHunkEdit(workspace: string, tracker: SessionDiffTracker, token: string, undo: boolean,
  write: (rel: string, oldText: string, newText: string) => Promise<boolean>,
  afterMutation: () => void): Promise<void> {
  const loc = location(workspace);
  const lock = acquireFileGuard(loc.lock, { label: "Workspace hunk guard", waitMs: 3000 });
  if (!lock) throw new Error("Workspace hunk guard is busy");
  try {
    const j = readJournal(loc);
    reconcile(loc, j);
    syncLedger(loc, tracker, j);
    if (j.edits.some(e => e.state === "unknown")) throw new Error("Unknown hunk outcome requires operator review");
    const edit = j.edits.find(e => e.id === token && e.anchor.session === tracker.getSessionId());
    if (!edit || edit.state !== (undo ? "applied" : "prepared")) throw new Error("Hunk confirmation is stale");
    if (undo) {
      const record = tracker.getRecord(edit.anchor.path);
      if (!record || record.unknownProvenance || record.externalInterveningEdit ||
          record.lastAfter.state !== "text" || record.lastAfter.content !== edit.ownedPost)
        throw new Error("Undo requires the current session-owned hunk");
    }
    const beforeCandidate = candidate(loc.workspace);
    const state = gitState(loc.workspace, edit.anchor.path);
    if (state.index !== edit.index || state.head !== edit.head || state.branch !== edit.branch) throw new Error("Git index or HEAD changed");
    const live = liveFile(loc.workspace, edit.anchor.path, undo ? edit.postFile : edit.anchor.file);
    if (undo && !edit.postFile) throw new Error("Undo has no verified postimage identity");
    const from = undo ? edit.post : edit.pre, to = undo ? edit.pre : edit.post;
    if (hash(live.text) !== hash(from)) throw new Error(undo ? "Undo requires the exact postimage" : "File changed after preview");
    if (!undo) {
      if (candidate(loc.workspace) !== edit.candidate) throw new Error("Candidate changed after preview");
      if (!j.feedback.some(f => f.kind === "reject" && f.state === "open" && f.anchor.id === edit.anchor.id))
        throw new Error("Hunk rejection is no longer open");
      const resolved = resolveAnchor(loc.workspace, tracker, edit.anchor.id, j, true);
      const at = uniqueAt(live.text, resolved.h.next);
      if (live.text.slice(0, at) + resolved.h.old + live.text.slice(at + resolved.h.next.length) !== to) throw new Error("Hunk context changed");
    }
    // Persist intent and protected preimage before invoking the write path.
    j.epoch = randomUUID();
    edit.direction = undo ? "undo" : "apply";
    edit.state = "unknown";
    save(loc, j);
    let ok = false;
    try { ok = await write(edit.anchor.path, from, to); }
    finally {
      afterMutation();
      const post = liveFile(loc.workspace, edit.anchor.path);
      if (hash(post.text) === hash(to)) {
        edit.state = undo ? "undone" : "applied";
        if (!undo) edit.postFile = post.file;
        resolveFeedback(j, edit.anchor, undo ? "open" : "resolved");
        save(loc, j);
        syncLedger(loc, tracker, j);
      } else if (hash(post.text) === hash(from)) {
        edit.state = undo ? "applied" : "prepared";
        save(loc, j);
      }
    }
    if (!ok || edit.state !== (undo ? "undone" : "applied")) throw new Error("Hunk write failed or could not be verified");
    const newCandidate = candidate(loc.workspace);
    if (newCandidate === beforeCandidate) throw new Error("Candidate identity did not reflect hunk mutation");
    const afterGit = gitState(loc.workspace, edit.anchor.path);
    if (afterGit.index !== edit.index || afterGit.head !== edit.head || afterGit.branch !== edit.branch) throw new Error("Git state changed during hunk write; recheck required");
  } finally { releaseFileGuard(lock); }
}
/** Called by candidate sealing and worktree gates under the same guard as hunk writes. */
export function withHunkSealGuard<T>(workspace: string, fn: () => T): T {
  return guarded(workspace, (loc, j) => {
    reconcile(loc, j);
    if (j.feedback.some(f => f.kind === "reject" && f.state === "open") || j.edits.some(e => e.state === "unknown"))
      throw new Error("Unresolved hunk rejection or edit blocks sealing");
    return fn();
  });
}
/** Mark the current hunk generation qualified only after a goal's authenticated seal succeeds. */
export function withHunkGoalSealGuard<T extends { sealed: boolean }>(workspace: string, fn: () => T): T {
  return guarded(workspace, (loc, journal) => {
    reconcile(loc, journal);
    if (journal.feedback.some(f => f.kind === "reject" && f.state === "open") || journal.edits.some(e => e.state === "unknown"))
      throw new Error("Unresolved hunk rejection or edit blocks sealing");
    const result = fn();
    if (result.sealed && journal.epoch) { journal.qualifiedEpoch = journal.epoch; save(loc, journal); }
    return result;
  });
}

export function hunkSealProblem(workspace: string): string | undefined {
  try { withHunkSealGuard(workspace, () => undefined); return undefined; }
  catch (e) { return e instanceof Error ? e.message : String(e); }
}

/** A durable generation changes before every write, including undo and interrupted writes. */
export function hunkQualificationEpoch(workspace: string): string | undefined {
  const dir = path.join(defaultSessionsDir(), "hunk-feedback");
  try { fs.lstatSync(dir); } catch (error: unknown) { if (errorCode(error) === "ENOENT") return undefined; throw error; }
  return readJournal(location(workspace)).epoch;
}
/** Read-only: an open rejection or an unknown edit leaves the candidate as unqualified as a newer hunk generation does. */
export function hunkQualificationProblem(workspace: string): string | undefined {
  try {
    const j = readJournal(location(workspace));
    if (j.feedback.some(f => f.kind === "reject" && f.state === "open") || j.edits.some(e => e.state === "unknown"))
      return "Unresolved hunk rejection or edit";
    return j.epoch && j.qualifiedEpoch !== j.epoch ? "Fresh verification required after hunk editing" : undefined;
  } catch (e) { return e instanceof Error ? e.message : String(e); }
}
/** Publish a worktree verification only if it started in the current hunk generation. */
export function withHunkVerificationGuard(workspace: string, expectedEpoch: string | undefined, fn: () => boolean): boolean {
  return guarded(workspace, (loc, j) => {
    reconcile(loc, j);
    if (j.epoch !== expectedEpoch || j.feedback.some(f => f.kind === "reject" && f.state === "open") ||
        j.edits.some(e => e.state === "unknown")) return false;
    const ok = fn();
    if (ok && j.epoch) { j.qualifiedEpoch = j.epoch; save(loc, j); }
    return ok;
  });
}

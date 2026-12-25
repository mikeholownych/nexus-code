/**
 * Durable per-session and per-turn diff ownership & provenance model (V132-11).
 *
 * Guarantees:
 * - Captures first-touch baseline per file before Nexus mutates it in a session,
 *   isolating pre-existing user work from Nexus-owned changes.
 * - Tracks per-turn deltas, SHA-256 content hashes, and durable per-file reviewed
 *   state in a private session ledger (`<sessionsDir>/<sessionId>.diff-ledger.json`),
 *   surviving compaction, restart, resume, and provider switches.
 * - Reconciles live disk state without touching workspace files, detecting intervening
 *   user edits (`conflict: true`) and refusing destructive revert on conflicts or
 *   external/user-owned files.
 * - Explicitly distinguishes errors (missing baseline, binary, oversized, unavailable
 *   Git metadata) from an empty/clean diff.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensurePrivateDir, writeFileDurably, writePrivateFile } from "./durable_file.js";
import { MAX_SNAPSHOT_BYTES, unifiedDiff, visibleControls, type FileChange, type FileSnapshot } from "../file_diff.js";
import { getGitInfo, trustedGitArgs } from "../git.js";
import { pathEscapesRoot } from "../path_within.js";
import { defaultSessionsDir } from "../session.js";
import type { DiffEngineeringReviewSummary } from "./engineering_review.js";

export const DIFF_LEDGER_VERSION = 1;
const MAX_STORED_TEXT_BYTES = 512 * 1024; // 512 KiB per inline snapshot to bound ledger disk size

export type DiffReviewScope = "session" | "turn" | "working" | "base";
export type DiffOwnership = "session" | "session_with_user_edits" | "external" | "unknown";
export type DiffFreshness = "live" | "final" | "stale" | "refreshed";
export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed";

export type TrackedSnapshot =
  | { state: "absent" }
  | { state: "text"; content: string; sha256: string; bytes: number }
  | { state: "binary"; sha256?: string; bytes: number }
  | { state: "oversized"; bytes: number; sha256?: string }
  | { state: "unreadable"; reason: string };

export interface SessionFileOperation {
  turnId: string;
  callId: string;
  tool: string;
  timestamp: string;
  kind: "added" | "modified" | "deleted";
  beforeHash?: string;
  afterHash?: string;
  added: number;
  removed: number;
}

export interface SessionFileRecord {
  path: string;
  baseline: TrackedSnapshot;
  lastAfter: TrackedSnapshot;
  lastTurnId?: string;
  lastTurnBefore?: TrackedSnapshot;
  operations: SessionFileOperation[];
  reviewed: boolean;
  reviewedHash?: string;
  /** True if an external actor modified this file between two Nexus edits (preserves mixed provenance). */
  externalInterveningEdit?: boolean;
  /** True if provenance cannot be verified (e.g. cancelled subagent partial write or unreadable baseline). */
  unknownProvenance?: boolean;
  /** Optional provenance note (e.g. subagent attribution or unknown-effect reason). */
  provenanceNote?: string;
}

export interface SessionDiffLedgerData {
  version: 1;
  sessionId: string;
  workspace: string;
  /** Git HEAD commit captured when the session ledger was initialized (used by `base` scope). */
  baseCommit?: string;
  updatedAt: string;
  turnOrder: string[];
  files: Record<string, SessionFileRecord>;
}

export interface ReviewRequirementItem {
  id: string;
  status: string;
  text: string;
}

export interface ReviewValidationSummary {
  verdict: "VERIFIED" | "REGRESSION_FREE" | "UNVERIFIED" | "BLOCKED" | "NONE";
  command?: string;
  receiptId?: string;
  validatedAt?: string;
  staleAfterEdit: boolean;
  detail?: string;
}

export interface ReviewFileEntry {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  ownership: DiffOwnership;
  added: number;
  removed: number;
  hunks: number;
  reviewed: boolean;
  staleReview: boolean;
  conflict: boolean;
  stale: boolean;
  binary: boolean;
  oversized: boolean;
  missingBaseline: boolean;
  revertible: boolean;
  revertReason?: string;
  turns: string[];
  operationCount: number;
  note?: string;
  diff: string;
}

export interface SessionDiffReviewSnapshot {
  version: 1;
  scope: DiffReviewScope;
  sessionId: string;
  turnId?: string;
  workspace: string;
  freshness: DiffFreshness;
  generatedAt: string;
  summary: {
    fileCount: number;
    sessionOwnedCount: number;
    externalCount: number;
    unknownCount?: number;
    reviewedCount: number;
    conflictCount: number;
    added: number;
    removed: number;
  };
  files: ReviewFileEntry[];
  requirements: ReviewRequirementItem[];
  validation: ReviewValidationSummary;
  /** Latest independent engineering review summary reconciled to this snapshot (V132-09 follow-up). */
  engineeringReview?: DiffEngineeringReviewSummary;
  errors: string[];
  /** Present if the full snapshot was also written to a private file for large TUI loading. */
  snapshotPath?: string;
  hunkFeedback?: { anchors: Array<{ id: string; path: string; index: number }>; feedback: Array<{ id: string; path: string; index: number; kind: "comment" | "reject"; message: string; state: "open" | "resolved" }>; edits: Array<{ id: string; state: string; path: string }> };
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function legacySessionFileStem(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "session";
}

function safeSessionFileStem(sessionId: string, workspace: string): string {
  const readable = sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48) || "session";
  const identity = createHash("sha256").update(`${sessionId}\0${path.resolve(workspace)}`).digest("hex").slice(0, 32);
  return `${readable}-${identity}`;
}

function normalizeRelPath(workspace: string, filePath: string): string | null {
  const wsRoot = path.resolve(workspace);
  const abs = path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(wsRoot, filePath);
  if (pathEscapesRoot(abs, wsRoot)) return null;
  const rel = path.relative(wsRoot, abs).split(path.sep).join("/");
  if (!rel || rel === "." || rel.startsWith("..")) return null;
  return rel;
}

export function captureTrackedSnapshot(absPath: string): TrackedSnapshot {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return { state: "unreadable", reason: "not a regular file" };
    if (stat.size > MAX_SNAPSHOT_BYTES) {
      return { state: "oversized", bytes: stat.size };
    }
    const buf = fs.readFileSync(absPath);
    if (buf.includes(0) || !isUtf8(buf)) {
      return { state: "binary", sha256: sha256Buffer(buf), bytes: buf.length };
    }
    const text = buf.toString("utf8");
    const digest = sha256Buffer(buf);
    if (buf.length > MAX_STORED_TEXT_BYTES) {
      return { state: "oversized", bytes: buf.length, sha256: digest };
    }
    return { state: "text", content: text, sha256: digest, bytes: buf.length };
  } catch (err: any) {
    if (err?.code === "ENOENT") return { state: "absent" };
    return { state: "unreadable", reason: err?.code ?? "unreadable" };
  }
}

export function fromFileSnapshot(snap: FileSnapshot | undefined, absPath?: string): TrackedSnapshot {
  if (!snap) return absPath ? captureTrackedSnapshot(absPath) : { state: "unreadable", reason: "missing snapshot" };
  if (snap.state === "absent") return { state: "absent" };
  if (snap.state === "text") {
    const bytes = Buffer.byteLength(snap.content, "utf8");
    const digest = sha256Text(snap.content);
    if (bytes > MAX_STORED_TEXT_BYTES) {
      return { state: "oversized", bytes, sha256: digest };
    }
    return { state: "text", content: snap.content, sha256: digest, bytes };
  }
  if (snap.reason.includes("binary")) {
    if (snap.sha256 && snap.bytes !== undefined) {
      return { state: "binary", bytes: snap.bytes, sha256: snap.sha256 };
    }
    return absPath ? captureTrackedSnapshot(absPath) : { state: "binary", bytes: 0 };
  }
  if (snap.reason.includes("larger than")) {
    return absPath ? captureTrackedSnapshot(absPath) : { state: "oversized", bytes: MAX_SNAPSHOT_BYTES + 1 };
  }
  return { state: "unreadable", reason: snap.reason };
}

function snapshotHash(snap: TrackedSnapshot): string | undefined {
  if (snap.state === "absent") return "ABSENT";
  if (snap.state === "text") return snap.sha256;
  if (snap.state === "binary" || snap.state === "oversized") return snap.sha256;
  return undefined;
}

function snapshotsEqual(a: TrackedSnapshot, b: TrackedSnapshot): boolean {
  if (a.state !== b.state) return false;
  if (a.state === "absent") return true;
  const ha = snapshotHash(a);
  const hb = snapshotHash(b);
  if (ha && hb) return ha === hb;
  return false;
}

function computeDiffBetween(displayPath: string, before: TrackedSnapshot, after: TrackedSnapshot): {
  status: DiffFileStatus;
  added: number;
  removed: number;
  hunks: number;
  diff: string;
  binary: boolean;
  oversized: boolean;
  missingBaseline: boolean;
  note?: string;
} {
  const status: DiffFileStatus = before.state === "absent" ? "added" : after.state === "absent" ? "deleted" : "modified";
  if (before.state === "binary" || after.state === "binary") {
    return {
      status,
      added: 0,
      removed: 0,
      hunks: 0,
      diff: "",
      binary: true,
      oversized: false,
      missingBaseline: false,
      note: "binary file — no line diff",
    };
  }
  if (before.state === "oversized" || after.state === "oversized") {
    const bytes = before.state === "oversized" ? before.bytes : (after as { bytes: number }).bytes;
    return {
      status,
      added: 0,
      removed: 0,
      hunks: 0,
      diff: "",
      binary: false,
      oversized: true,
      missingBaseline: false,
      note: `oversized file (${Math.round(bytes / 1024)} KiB) — snapshot omitted`,
    };
  }
  if (before.state === "unreadable" || after.state === "unreadable") {
    const reason = before.state === "unreadable" ? before.reason : (after as { reason: string }).reason;
    return {
      status,
      added: 0,
      removed: 0,
      hunks: 0,
      diff: "",
      binary: false,
      oversized: false,
      missingBaseline: before.state === "unreadable",
      note: `snapshot unavailable (${reason})`,
    };
  }
  const oldText = before.state === "text" ? before.content : "";
  const newText = after.state === "text" ? after.content : "";
  const computed = unifiedDiff(displayPath, oldText, newText, status);
  return {
    status,
    added: computed.added,
    removed: computed.removed,
    hunks: computed.hunks ?? 0,
    diff: visibleControls(computed.diff),
    binary: false,
    oversized: false,
    missingBaseline: false,
  };
}

function gitBytes(cwd: string, args: string[]): Buffer {
  return execFileSync("git", [...trustedGitArgs(cwd), ...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function gitNames(bytes: Buffer): string[] {
  if (!isUtf8(bytes)) throw new Error("Git returned a filename that cannot be represented as UTF-8");
  return bytes.length ? bytes.toString("utf8").split("\0") : [];
}

function displayPath(name: string): string {
  return visibleControls(name).replace(/\n/g, "\\n").replace(/\t/g, "\\t");
}

type GitChange = { oldPath?: string; status: DiffFileStatus; diff: string; binary: boolean };

/** --raw -z -p produces a NUL-separated identity table and patches in the
 * same order. Git's quoted patch headers are only for display. */
function readGitChanges(raw: Buffer, changes: Map<string, GitChange>): void {
  if (!raw.length) return;
  const end = raw.indexOf("\0\0");
  if (end < 0) throw new Error("Missing Git raw diff records");
  const records = gitNames(raw.subarray(0, end));
  const patches = raw.subarray(end + 2).toString("utf8").split(/(?=^diff --git )/m);
  let i = 0;
  let b = 0;
  while (i < records.length) {
    const code = records[i++]?.split(" ").at(-1)?.[0];
    const oldPath = records[i++];
    const name = code === "R" ? records[i++] : oldPath;
    // A type change (file <-> symlink) is one raw record but two patch blocks:
    // git emits the delete and the create separately.
    const block = code === "T" ? `${patches[b] ?? ""}${patches[b + 1] ?? ""}` : patches[b];
    b += code === "T" ? 2 : 1;
    if (!code || !name || !oldPath || !block?.startsWith("diff --git ") || (code === "T" && !patches[b - 1])) {
      throw new Error("Git raw identity and patch counts disagree");
    }
    const status = code === "R" ? "renamed" : code === "D" ? "deleted" : code === "A" ? "added" : "modified";
    changes.set(name, {
      ...(code === "R" ? { oldPath } : {}),
      status,
      // Remove Git's framing LF only. The last line can carry whitespace.
      diff: visibleControls(block.endsWith("\n") ? block.slice(0, -1) : block),
      binary: /^(Binary files |GIT binary patch)/m.test(block),
    });
  }
  if (b !== patches.length) throw new Error("Git raw identity and patch counts disagree");
}

function countDiffStats(diff: string): { added: number; removed: number; hunks: number } {
  let added = 0;
  let removed = 0;
  let hunks = 0;
  let inHunk = false;
  for (const line of diff ? diff.split("\n") : []) {
    if (line.startsWith("@@")) {
      hunks++;
      inHunk = true;
    } else if (line.startsWith("diff --git ")) {
      inHunk = false;
    } else if (inHunk) {
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) removed++;
    }
  }
  return { added, removed, hunks };
}

/**
 * Durable per-session diff ownership tracker.
 * Loads existing ledger automatically for resumed sessions and writes atomically on every update.
 */
export class SessionDiffTracker {
  private workspace: string;
  private sessionsDir: string;
  private sessionId: string;
  private ledger: SessionDiffLedgerData;

  constructor(workspace: string, sessionId: string, sessionsDir?: string) {
    this.workspace = path.resolve(workspace);
    this.sessionsDir = sessionsDir || defaultSessionsDir();
    this.sessionId = sessionId;
    this.ledger = this.loadLedger(sessionId);
  }

  public getSessionId(): string {
    return this.sessionId;
  }

  public getTurnCount(): number {
    return this.ledger.turnOrder.length;
  }

  public getLedgerPath(sessionId: string = this.sessionId): string {
    return path.join(this.sessionsDir, `${safeSessionFileStem(sessionId, this.workspace)}.diff-ledger.json`);
  }

  public getSnapshotArtifactPath(sessionId: string = this.sessionId): string {
    return path.join(this.sessionsDir, `${safeSessionFileStem(sessionId, this.workspace)}.review-snapshot.json`);
  }

  /** Switch to another session (e.g., on /resume or /new) and load its durable ledger. */
  public switchSession(nextSessionId: string): void {
    this.sessionId = nextSessionId;
    this.ledger = this.loadLedger(nextSessionId);
  }

  /** Rebind session ID and/or storage directory (used by SidecarServer / SessionManager). */
  public rebind(nextSessionId: string, sessionsDir?: string): void {
    if (sessionsDir) this.sessionsDir = sessionsDir;
    this.sessionId = nextSessionId;
    this.ledger = this.loadLedger(nextSessionId);
  }

  /** Update workspace root when the agent switches directories or worktrees. */
  public setWorkspace(nextWorkspace: string): void {
    const resolved = path.resolve(nextWorkspace);
    if (resolved !== this.workspace) {
      this.workspace = resolved;
      this.ledger = this.loadLedger(this.sessionId);
    }
  }

  public hasSessionEdits(): boolean {
    return Object.keys(this.ledger.files).length > 0;
  }

  public getTrackedPaths(): string[] {
    return Object.keys(this.ledger.files).sort();
  }

  public getRecord(relPath: string): SessionFileRecord | undefined {
    const norm = normalizeRelPath(this.workspace, relPath);
    return norm ? this.ledger.files[norm] : undefined;
  }

  private emptyLedger(sessionId: string): SessionDiffLedgerData {
    let baseCommit: string | undefined;
    const info = getGitInfo(this.workspace);
    if (info.isRepo) {
      try {
        const sha = gitBytes(this.workspace, ["rev-parse", "--verify", "HEAD"]).toString("utf8").trim();
        if (/^[0-9a-f]{7,64}$/i.test(sha)) baseCommit = sha;
      } catch {
        // Unborn HEAD or unavailable ref; `base` scope will fall back to HEAD/working-tree diff.
      }
    }
    return {
      version: DIFF_LEDGER_VERSION,
      sessionId,
      workspace: this.workspace,
      ...(baseCommit ? { baseCommit } : {}),
      updatedAt: new Date().toISOString(),
      turnOrder: [],
      files: {},
    };
  }

  private loadLedger(sessionId: string): SessionDiffLedgerData {
    const file = this.getLedgerPath(sessionId);
    const legacyFile = path.join(this.sessionsDir, `${legacySessionFileStem(sessionId)}.diff-ledger.json`);
    for (const candidate of [file, ...(legacyFile === file ? [] : [legacyFile])]) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as Partial<SessionDiffLedgerData>;
        if (parsed?.sessionId !== sessionId || typeof parsed.workspace !== "string" || path.resolve(parsed.workspace) !== this.workspace) {
          continue;
        }
        if (parsed.version === DIFF_LEDGER_VERSION && parsed.files && typeof parsed.files === "object" && !Array.isArray(parsed.files)) {
        const baseCommit =
          typeof parsed.baseCommit === "string" && /^[0-9a-f]{7,64}$/i.test(parsed.baseCommit)
            ? parsed.baseCommit
            : undefined;
        return {
          version: DIFF_LEDGER_VERSION,
          sessionId,
          workspace: parsed.workspace || this.workspace,
          ...(baseCommit ? { baseCommit } : {}),
          updatedAt: parsed.updatedAt || new Date().toISOString(),
          turnOrder: Array.isArray(parsed.turnOrder) ? parsed.turnOrder.filter((t) => typeof t === "string") : [],
          files: parsed.files,
        };
        }
      } catch {
        // A corrupt or ambiguous legacy ledger is never rebound to a new identity.
      }
    }
    return this.emptyLedger(sessionId);
  }

  private persist(): void {
    try {
      ensurePrivateDir(this.sessionsDir);
      this.ledger.updatedAt = new Date().toISOString();
      writePrivateFile(this.getLedgerPath(), JSON.stringify(this.ledger, null, 2));
    } catch {
      // Best-effort persistence: never crash an active tool turn on state-dir write error.
    }
  }

  /**
   * Records a successful Nexus file-edit operation with exact before/after snapshots.
   * Captures `baseline` only on first touch so pre-existing user edits remain outside Nexus's delta.
   */
  public recordEdit(input: {
    turnId: string;
    callId: string;
    tool: string;
    filePath: string;
    before?: FileSnapshot;
    after?: FileSnapshot;
    change: FileChange;
  }): SessionFileRecord | null {
    const rel = normalizeRelPath(this.workspace, input.filePath);
    if (!rel) return null;
    const abs = path.resolve(this.workspace, rel);
    const beforeTracked = fromFileSnapshot(input.before);
    const afterTracked = fromFileSnapshot(input.after, abs);
    const beforeHash = snapshotHash(beforeTracked);
    const afterHash = snapshotHash(afterTracked);

    let record = this.ledger.files[rel];
    if (!record) {
      record = {
        path: rel,
        baseline: beforeTracked,
        lastAfter: afterTracked,
        lastTurnId: input.turnId,
        lastTurnBefore: beforeTracked,
        operations: [],
        reviewed: false,
        ...(beforeTracked.state === "unreadable" || afterTracked.state === "unreadable"
          ? { unknownProvenance: true, provenanceNote: "Baseline or post-write snapshot was unreadable; ownership cannot be verified." }
          : {}),
      };
      this.ledger.files[rel] = record;
    } else {
      // V132-12: Detect intervening external/user/formatter edits between two Nexus edits!
      // Never silently fold an external delta into purely Nexus-owned provenance.
      if (!snapshotsEqual(beforeTracked, record.lastAfter)) {
        record.externalInterveningEdit = true;
        record.provenanceNote =
          "An external actor modified this file between Nexus edits; external changes are preserved and auto-revert is disabled.";
      }
      if (record.lastTurnId !== input.turnId) {
        record.lastTurnId = input.turnId;
        record.lastTurnBefore = beforeTracked;
      }
      record.lastAfter = afterTracked;
      // Invalidate reviewed state whenever the file's content hash changes.
      if (record.reviewed && record.reviewedHash !== afterHash) {
        record.reviewed = false;
      }
    }

    record.operations.push({
      turnId: input.turnId,
      callId: input.callId,
      tool: input.tool,
      timestamp: new Date().toISOString(),
      kind: input.change.kind,
      beforeHash,
      afterHash,
      added: input.change.added,
      removed: input.change.removed,
    });

    if (!this.ledger.turnOrder.includes(input.turnId)) {
      this.ledger.turnOrder.push(input.turnId);
    }

    this.persist();
    return record;
  }

  /**
   * Records a file whose provenance is explicitly unknown (e.g., partial/cancelled subagent mutation
   * or uncertain outcome after crash/timeout). Unknown provenance is NEVER reported as clean session ownership
   * and NEVER auto-reverted.
   */
  public recordUnknownMutation(filePath: string, reason: string, turnId = "turn-unknown"): SessionFileRecord | null {
    const rel = normalizeRelPath(this.workspace, filePath);
    if (!rel) return null;
    const abs = path.resolve(this.workspace, rel);
    const current = captureTrackedSnapshot(abs);
    let record = this.ledger.files[rel];
    if (!record) {
      record = {
        path: rel,
        baseline: { state: "unreadable", reason: "unknown baseline" },
        lastAfter: current,
        lastTurnId: turnId,
        operations: [],
        reviewed: false,
        unknownProvenance: true,
        provenanceNote: reason,
      };
      this.ledger.files[rel] = record;
    } else {
      record.unknownProvenance = true;
      record.provenanceNote = reason;
      record.reviewed = false;
      record.lastAfter = current;
    }
    this.persist();
    return record;
  }

  /**
   * Attributes a delegated subagent's tracked file mutations back to the parent session (V132-12).
   * - Completed subagents merge cleanly into the parent ledger (flagging overlaps as mixed/conflicted).
   * - Cancelled/failed subagents mark touched paths as `unknown` provenance so partial writes are never
   *   treated as verified or safely auto-reverted.
   */
  public mergeSubagentTracker(
    child: SessionDiffTracker,
    attribution: { subagentId: string; role: string; completed: boolean },
  ): string[] {
    const touched = child.getTrackedPaths();
    for (const rel of touched) {
      const childRec = child.getRecord(rel);
      if (!childRec) continue;
      if (!attribution.completed) {
        this.recordUnknownMutation(
          rel,
          `Subagent (${attribution.role}/${attribution.subagentId}) stopped before completion after mutating this file; effect requires verification.`,
        );
        continue;
      }
      const parentRec = this.ledger.files[rel];
      const taggedOps = childRec.operations.map((op) => ({
        ...op,
        tool: `${op.tool}[subagent:${attribution.role}]`,
      }));
      if (!parentRec) {
        this.ledger.files[rel] = {
          ...childRec,
          operations: taggedOps,
          reviewed: false,
          provenanceNote: childRec.provenanceNote || `Edited by delegated ${attribution.role} subagent (${attribution.subagentId}).`,
        };
      } else {
        if (!snapshotsEqual(childRec.baseline, parentRec.lastAfter)) {
          parentRec.externalInterveningEdit = true;
        }
        if (childRec.externalInterveningEdit) parentRec.externalInterveningEdit = true;
        if (childRec.unknownProvenance) parentRec.unknownProvenance = true;
        parentRec.lastAfter = childRec.lastAfter;
        parentRec.operations.push(...taggedOps);
        parentRec.reviewed = false;
      }
    }
    if (touched.length > 0) this.persist();
    return touched;
  }

  /** Toggle or explicitly set durable reviewed state for a tracked file. */
  public setReviewed(filePath: string, reviewed?: boolean): { ok: boolean; path?: string; reviewed?: boolean; error?: string } {
    const rel = normalizeRelPath(this.workspace, filePath);
    if (!rel) return { ok: false, error: `Path '${filePath}' escapes workspace boundary.` };
    const record = this.ledger.files[rel];
    if (!record) {
      return { ok: false, error: `File '${rel}' is not tracked as a session-owned change.` };
    }
    const next = reviewed ?? !record.reviewed;
    const disk = captureTrackedSnapshot(path.resolve(this.workspace, rel));
    record.reviewed = next;
    record.reviewedHash = next ? (snapshotHash(disk) ?? snapshotHash(record.lastAfter)) : undefined;
    this.persist();
    return { ok: true, path: rel, reviewed: record.reviewed };
  }

  /**
   * Safe per-file revert of strictly Nexus-owned changes (V132-11).
   * Never modifies files outside workspace jail, protected paths, external/user-owned files,
   * or files modified externally after Nexus's last edit (`conflict`).
   */
  public revertFile(
    filePath: string,
    options: {
      readOnly?: boolean;
      isPathProtected?: (targetPath: string) => { protected: boolean; reason?: string };
    } = {},
  ): { success: boolean; code: string; message: string } {
    if (options.readOnly) {
      return {
        success: false,
        code: "READ_ONLY_DENIED",
        message: `Refused to revert '${filePath}': session is in read-only mode.`,
      };
    }

    const rel = normalizeRelPath(this.workspace, filePath);
    if (!rel) {
      return {
        success: false,
        code: "WORKSPACE_CONFINEMENT",
        message: `Security Violation: '${filePath}' escapes workspace boundary.`,
      };
    }
    const abs = path.resolve(this.workspace, rel);

    // Symlink confinement check (covers both existing targets and nearest existing ancestor when target is absent)
    try {
      const realWs = fs.realpathSync(this.workspace);
      let checkPath = abs;
      while (!fs.existsSync(checkPath)) {
        const parent = path.dirname(checkPath);
        if (parent === checkPath) break;
        checkPath = parent;
      }
      if (fs.existsSync(checkPath)) {
        const realCheck = fs.realpathSync(checkPath);
        if (pathEscapesRoot(realCheck, realWs)) {
          return {
            success: false,
            code: "WORKSPACE_CONFINEMENT",
            message: `Security Violation: symlink '${rel}' escapes workspace jail.`,
          };
        }
      }
    } catch {
      return {
        success: false,
        code: "WORKSPACE_CONFINEMENT",
        message: `Security Violation: could not verify realpath confinement for '${rel}'.`,
      };
    }

    if (options.isPathProtected) {
      const prot = options.isPathProtected(abs);
      if (prot.protected) {
        return {
          success: false,
          code: "PROTECTED_PATH",
          message: prot.reason || `Refused to revert protected path '${rel}'.`,
        };
      }
    }

    const record = this.ledger.files[rel];
    if (!record) {
      return {
        success: false,
        code: "NOT_SESSION_OWNED",
        message: `Cannot revert '${rel}': this file was not modified by Nexus in this session (user-owned or external change).`,
      };
    }

    // Conflict detection: refuse revert if provenance is unknown, an external edit interleaved between
    // Nexus turns, or current on-disk state diverged after Nexus's last recorded edit.
    if (record.unknownProvenance) {
      return {
        success: false,
        code: "UNKNOWN_PROVENANCE",
        message: `Cannot revert '${rel}': file provenance is unknown (${record.provenanceNote || "partial or unattributable change"}).`,
      };
    }
    if (record.externalInterveningEdit) {
      return {
        success: false,
        code: "CONFLICT_USER_EDITS",
        message: `Conflict: '${rel}' contains interleaved external/user edits between Nexus turns. Revert refused to protect non-Nexus edits.`,
      };
    }
    const currentDisk = captureTrackedSnapshot(abs);
    if (!snapshotsEqual(currentDisk, record.lastAfter)) {
      return {
        success: false,
        code: "CONFLICT_USER_EDITS",
        message: `Conflict: '${rel}' has been modified externally after Nexus's last edit. Revert refused to protect your edits.`,
      };
    }

    if (record.baseline.state !== "absent" && record.baseline.state !== "text") {
      return {
        success: false,
        code: "MISSING_BASELINE",
        message: `Cannot revert '${rel}': original baseline snapshot is unavailable (${record.baseline.state}).`,
      };
    }

    try {
      if (record.baseline.state === "absent") {
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
      } else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        writeFileDurably(abs, record.baseline.content);
      }
      delete this.ledger.files[rel];
      this.persist();
      return {
        success: true,
        code: "REVERTED",
        message: record.baseline.state === "absent"
          ? `Reverted '${rel}' (removed file created by this session).`
          : `Reverted '${rel}' to its pre-session baseline.`,
      };
    } catch (err: any) {
      return {
        success: false,
        code: "REVERT_FAILED",
        message: `Failed to revert '${rel}': ${err?.message ?? String(err)}`,
      };
    }
  }

  /**
   * Builds a complete, truthful review snapshot for the requested scope (`session`, `turn`, `working`, `base`).
   * Never mutates workspace files on disk.
   */
  public buildReviewSnapshot(
    scope: DiffReviewScope = "session",
    context: {
      busy?: boolean;
      turnId?: string;
      requirements?: ReviewRequirementItem[];
      validation?: ReviewValidationSummary;
      engineeringReview?: DiffEngineeringReviewSummary;
      refreshed?: boolean;
      writeArtifact?: boolean;
    } = {},
  ): SessionDiffReviewSnapshot {
    const errors: string[] = [];
    const files: ReviewFileEntry[] = [];
    const targetTurnId = scope === "turn"
      ? (context.turnId || this.ledger.turnOrder[this.ledger.turnOrder.length - 1])
      : undefined;

    if (scope === "session" || scope === "turn") {
      const records = Object.values(this.ledger.files).sort((a, b) => a.path.localeCompare(b.path));
      for (const record of records) {
        if (scope === "turn") {
          if (!targetTurnId || !record.operations.some((op) => op.turnId === targetTurnId)) {
            continue;
          }
        }
        const beforeSnap = scope === "turn" && record.lastTurnId === targetTurnId && record.lastTurnBefore
          ? record.lastTurnBefore
          : record.baseline;
        const afterSnap = record.lastAfter;

        // Skip net-zero changes where baseline == lastAfter and disk still matches
        const abs = path.resolve(this.workspace, record.path);
        const currentDisk = captureTrackedSnapshot(abs);
        const diskMatchesAfter = snapshotsEqual(currentDisk, afterSnap);
        const conflict = !diskMatchesAfter || Boolean(record.externalInterveningEdit);
        const isUnknown = Boolean(record.unknownProvenance) || record.baseline.state === "unreadable";
        const ownership: DiffOwnership = isUnknown
          ? "unknown"
          : conflict
            ? "session_with_user_edits"
            : "session";

        if (!conflict && !isUnknown && snapshotsEqual(beforeSnap, afterSnap)) {
          continue;
        }

        const computed = computeDiffBetween(record.path, beforeSnap, afterSnap);
        const currentHash = snapshotHash(currentDisk) ?? snapshotHash(afterSnap);
        const staleReview = Boolean(record.reviewed && record.reviewedHash && currentHash && record.reviewedHash !== currentHash);
        const effectiveReviewed = Boolean(record.reviewed && !staleReview);

        let revertible = false;
        let revertReason: string | undefined;
        if (isUnknown) {
          revertReason = record.provenanceNote || "Provenance is unknown; automatic revert disabled.";
        } else if (record.externalInterveningEdit) {
          revertReason = "External/user edits interleaved between Nexus turns; revert disabled to protect user changes.";
        } else if (!diskMatchesAfter) {
          revertReason = "Modified externally after Nexus's last edit; revert disabled to protect user changes.";
        } else if (record.baseline.state !== "absent" && record.baseline.state !== "text") {
          revertReason = `Pre-session baseline is ${record.baseline.state}; revert unavailable.`;
        } else {
          revertible = true;
        }

        const noteParts: string[] = [];
        if (computed.note) noteParts.push(computed.note);
        if (record.provenanceNote) noteParts.push(record.provenanceNote);
        if (!diskMatchesAfter) noteParts.push("CONFLICT: file was modified externally after Nexus edited it (showing Nexus-owned delta; revert disabled).");
        if (staleReview) noteParts.push("Reviewed state invalidated because the file changed after review.");

        const turns = [...new Set(record.operations.map((op) => op.turnId))];
        files.push({
          path: record.path,
          status: computed.status,
          ownership,
          added: computed.added,
          removed: computed.removed,
          hunks: computed.hunks,
          reviewed: effectiveReviewed,
          staleReview,
          conflict,
          stale: conflict || staleReview,
          binary: computed.binary,
          oversized: computed.oversized,
          missingBaseline: computed.missingBaseline,
          revertible,
          ...(revertReason ? { revertReason } : {}),
          turns,
          operationCount: record.operations.length,
          ...(noteParts.length ? { note: noteParts.join(" ") } : {}),
          diff: computed.diff,
        });
      }
    } else {
      // `working` (staged + unstaged + untracked vs current HEAD) or `base` (cumulative vs session baseCommit, falling back to HEAD)
      const info = getGitInfo(this.workspace);
      if (!info.isRepo) {
        errors.push(info.refusal || "Git metadata is unavailable in this workspace; switch to Session scope to inspect Nexus-owned changes.");
      } else {
        try {
          const args = ["diff", "--raw", "-z", "-p", "--relative", "--no-color", "--no-ext-diff", "--no-textconv", "-M"];
          const byFile = new Map<string, GitChange>();
          const refs = scope === "base" && this.ledger.baseCommit ? [this.ledger.baseCommit, "HEAD"] : ["HEAD"];
          let raw: Buffer | undefined;
          for (const ref of refs) {
            try {
              raw = gitBytes(this.workspace, [...args, ref, "--"]);
              break;
            } catch {
              // Fall back to HEAD when the session base is no longer available.
            }
          }
          if (raw === undefined) {
            // Unborn HEAD has separate staged and unstaged patches.
            readGitChanges(gitBytes(this.workspace, [...args, "--cached"]), byFile);
            readGitChanges(gitBytes(this.workspace, args), byFile);
          } else {
            readGitChanges(raw, byFile);
          }

          const others = gitBytes(this.workspace, ["ls-files", "--others", "--exclude-standard", "-z"]);
          for (const rel of gitNames(others)) {
            if (!rel || rel === ".nexus" || rel.startsWith(".nexus/") || byFile.has(rel)) continue;
            const abs = path.resolve(this.workspace, rel);
            if (pathEscapesRoot(abs, this.workspace)) continue;
            const snap = captureTrackedSnapshot(abs);
            const computed = computeDiffBetween(displayPath(rel), { state: "absent" }, snap);
            byFile.set(rel, {
              status: "added",
              diff: computed.diff,
              binary: computed.binary,
            });
          }

          for (const [relPath, entry] of [...byFile.entries()].sort(([a], [b]) => a.localeCompare(b))) {
            const record = this.ledger.files[relPath];
            const stats = countDiffStats(entry.diff);
            const abs = path.resolve(this.workspace, relPath);
            const diskSnap = captureTrackedSnapshot(abs);
            let ownership: DiffOwnership = "external";
            let conflict = false;
            let reviewed = false;
            let staleReview = false;
            let revertible = false;
            let revertReason: string | undefined = "File was not edited by Nexus in this session (read-only).";

            if (record) {
              const diskMatchesAfter = snapshotsEqual(diskSnap, record.lastAfter);
              const isUnknown = Boolean(record.unknownProvenance) || record.baseline.state === "unreadable";
              conflict = !diskMatchesAfter || Boolean(record.externalInterveningEdit);
              ownership = isUnknown
                ? "unknown"
                : conflict
                  ? "session_with_user_edits"
                  : "session";
              const currentHash = snapshotHash(diskSnap) ?? snapshotHash(record.lastAfter);
              staleReview = Boolean(record.reviewed && record.reviewedHash && currentHash && record.reviewedHash !== currentHash);
              reviewed = Boolean(record.reviewed && !staleReview);
              if (isUnknown) {
                revertReason = record.provenanceNote || "Provenance is unknown; automatic revert disabled.";
              } else if (record.externalInterveningEdit) {
                revertReason = "External/user edits interleaved between Nexus turns; revert disabled to protect user changes.";
              } else if (!diskMatchesAfter) {
                revertReason = "Modified externally after Nexus's last edit; revert disabled.";
              } else if (record.baseline.state === "absent" || record.baseline.state === "text") {
                revertible = true;
                revertReason = undefined;
              } else {
                revertReason = `Pre-session baseline is ${record.baseline.state}; revert unavailable.`;
              }
            }

            const oversized = diskSnap.state === "oversized";
            const noteParts: string[] = [];
            if (entry.binary) noteParts.push("binary file — no line diff");
            if (oversized) noteParts.push("oversized file — line detail omitted");
            if (ownership === "external") noteParts.push("external / pre-existing change (not made by this session)");
            if (conflict) noteParts.push("CONFLICT: contains both Nexus session edits and external/user edits");

            files.push({
              path: relPath,
              ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
              status: entry.status,
              ownership,
              added: stats.added,
              removed: stats.removed,
              hunks: stats.hunks,
              reviewed,
              staleReview,
              conflict,
              stale: conflict || staleReview,
              binary: entry.binary,
              oversized,
              missingBaseline: false,
              revertible,
              ...(revertReason ? { revertReason } : {}),
              turns: record ? [...new Set(record.operations.map((op) => op.turnId))] : [],
              operationCount: record ? record.operations.length : 0,
              ...(noteParts.length ? { note: noteParts.join("; ") } : {}),
              diff: entry.diff,
            });
          }
        } catch (err: any) {
          errors.push(`Git diff failed: ${err?.message ?? String(err)}`);
        }
      }
    }

    const summary = {
      fileCount: files.length,
      sessionOwnedCount: files.filter((f) => f.ownership === "session" || f.ownership === "session_with_user_edits").length,
      externalCount: files.filter((f) => f.ownership === "external").length,
      unknownCount: files.filter((f) => f.ownership === "unknown").length,
      reviewedCount: files.filter((f) => f.reviewed).length,
      conflictCount: files.filter((f) => f.conflict).length,
      added: files.reduce((s, f) => s + f.added, 0),
      removed: files.reduce((s, f) => s + f.removed, 0),
    };

    const freshness: DiffFreshness = context.busy
      ? "live"
      : summary.conflictCount > 0 || files.some((f) => f.stale)
        ? "stale"
        : context.refreshed
          ? "refreshed"
          : "final";

    const snapshot: SessionDiffReviewSnapshot = {
      version: 1,
      scope,
      sessionId: this.sessionId,
      ...(targetTurnId ? { turnId: targetTurnId } : {}),
      workspace: this.workspace,
      freshness,
      generatedAt: new Date().toISOString(),
      summary,
      files,
      requirements: context.requirements ?? [],
      validation: context.validation ?? { verdict: "NONE", staleAfterEdit: false },
      ...(context.engineeringReview ? { engineeringReview: context.engineeringReview } : {}),
      errors,
    };

    if (context.writeArtifact) {
      try {
        ensurePrivateDir(this.sessionsDir);
        const artifact = this.getSnapshotArtifactPath();
        writePrivateFile(artifact, JSON.stringify(snapshot));
        snapshot.snapshotPath = artifact;
      } catch {
        // Non-fatal: inline fallback still works.
      }
    }

    return snapshot;
  }
}

/** Human-readable CLI/REPL formatting of a `SessionDiffReviewSnapshot` for `/diff`. */
export function formatSessionDiffText(snapshot: SessionDiffReviewSnapshot): string {
  const scopeLabel = snapshot.scope === "session"
    ? "Session diff (Nexus-owned changes in this session)"
    : snapshot.scope === "turn"
      ? `Turn diff (changes in turn ${snapshot.turnId ?? "latest"})`
      : snapshot.scope === "base"
        ? "Base diff (session base vs working tree + untracked; ownership annotated)"
        : "Working-tree diff (staged + unstaged + untracked; ownership annotated)";

  const lines: string[] = [];
  if (snapshot.errors.length > 0) {
    lines.push(`${scopeLabel} [${snapshot.freshness.toUpperCase()}]`);
    for (const err of snapshot.errors) lines.push(`Error: ${err}`);
    return lines.join("\n");
  }

  if (snapshot.files.length === 0) {
    const valNote = snapshot.validation.verdict !== "NONE"
      ? ` Validation: ${snapshot.validation.verdict}${snapshot.validation.staleAfterEdit ? " (STALE)" : ""}.`
      : "";
    return `${scopeLabel}: no changes.${valNote}`;
  }

  lines.push(
    `# ${scopeLabel} · ${snapshot.summary.fileCount} file(s) (+${snapshot.summary.added} -${snapshot.summary.removed}) · ` +
    `${snapshot.summary.reviewedCount}/${snapshot.summary.fileCount} reviewed · ${snapshot.freshness.toUpperCase()}` +
    (snapshot.summary.conflictCount > 0 ? ` · ${snapshot.summary.conflictCount} CONFLICT(S)` : ""),
  );

  if (snapshot.validation.verdict !== "NONE") {
    lines.push(
      `# Validation: ${snapshot.validation.verdict}` +
      (snapshot.validation.staleAfterEdit ? " (STALE after edit)" : "") +
      (snapshot.validation.command ? ` · ${snapshot.validation.command}` : ""),
    );
  }
  if (snapshot.requirements.length > 0) {
    const verified = snapshot.requirements.filter((r) => r.status === "verified").length;
    lines.push(`# Requirements: ${verified}/${snapshot.requirements.length} verified`);
  }
  if (snapshot.engineeringReview) {
    const er = snapshot.engineeringReview;
    lines.push(
      `# Independent Review [${er.reviewId}]: ${er.verdict.toUpperCase()}${er.stale ? " (STALE)" : ""} · ` +
      `unresolved=${er.unresolvedCount} addressed=${er.addressedCount} accepted=${er.acceptedAsRiskCount} · ${er.independenceLabel}`,
    );
  }

  for (const file of snapshot.files) {
    const badge = file.status === "added" ? "A" : file.status === "deleted" ? "D" : file.status === "renamed" ? "R" : "M";
    const rev = file.reviewed ? "[✓]" : "[ ]";
    const own = file.ownership === "session"
      ? "session"
      : file.ownership === "session_with_user_edits"
        ? "CONFLICT:session+user"
        : file.ownership === "unknown"
          ? "unknown"
          : "external";
    lines.push(`# ${rev} [${badge}] ${displayPath(file.path)} (+${file.added} -${file.removed}) [${own}]${file.note ? ` — ${file.note}` : ""}`);
    const fileFindings = snapshot.engineeringReview?.findings.filter((f) => f.file === file.path) ?? [];
    for (const f of fileFindings) {
      const loc = f.lineStart !== undefined ? `:${f.lineStart}` : "";
      const hunk = f.hunkIndex !== undefined ? ` hunk#${f.hunkIndex}` : "";
      const sym = f.symbol ? ` (${f.symbol})` : "";
      lines.push(
        `#   [REVIEWER FINDING ${f.id}] [${f.severity.toUpperCase()}/${f.confidence}] (${f.disposition}${f.stale ? ", STALE" : ""}) ${f.file}${loc}${hunk}${sym}: ${f.title}`,
      );
    }
    if (file.diff) {
      lines.push(file.diff);
    }
  }

  return lines.join("\n");
}

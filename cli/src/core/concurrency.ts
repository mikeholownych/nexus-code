/**
 * Collaborative Work & Optimistic Concurrency Coordinator (V132-12).
 *
 * Enforces safe coexistence with uncooperative external actors (users, IDEs, formatters,
 * generators, CI, other coding clients) AND cooperating Nexus sessions/subagents:
 *
 * - Optimistic content-hash baselines captured on read/write and re-verified immediately
 *   before committing writes (including in-worker Rust pre-rename TOCTOU checks).
 * - Non-overlapping hunk preservation for edit_file / patch_file when external changes
 *   occurred elsewhere in the same file, paired with explicit mixed-ownership tagging.
 * - Typed 5-state mutation outcomes: APPLIED, ALREADY_APPLIED, NOT_APPLIED,
 *   PARTIALLY_APPLIED, CONFLICTED, UNKNOWN.
 * - Idempotent retry detection after uncertain/unknown outcomes.
 * - Anti-retry-loop cap on consecutive conflicts against an unchanged disk hash.
 * - Non-blocking advisory cross-session file claims stored in private state storage
 *   (never inside the workspace; never treated as protection against uncooperative actors).
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensurePrivateDir, writePrivateFile } from "./durable_file.js";
import { withStateStoreGuard } from "./state_store_guard.js";
import { pathEscapesRoot } from "../path_within.js";
import { defaultSessionsDir } from "../session.js";

const MAX_HASH_BYTES = 8 * 1024 * 1024;
const MAX_CONSECUTIVE_CONFLICTS = 2;
const ADVISORY_CLAIM_TTL_MS = 10 * 60 * 1000;

export type MutationOutcome =
  | "APPLIED"
  | "ALREADY_APPLIED"
  | "NOT_APPLIED"
  | "PARTIALLY_APPLIED"
  | "CONFLICTED"
  | "UNKNOWN";

export type ConflictCode =
  | "CONFLICT_STALE_READ"
  | "CONFLICT_CONCURRENT_CREATE"
  | "CONFLICT_CONCURRENT_DELETE"
  | "CONFLICT_STALE_DELETE"
  | "CONFLICT_HUNK_OVERLAP"
  | "CONFLICT_TOCTOU"
  | "CONFLICT_RETRY_LIMIT"
  | "CONFLICT_NO_BASELINE"
  | "PARTIAL_WRITE_DETECTED";

export interface FileBaseline {
  relPath: string;
  exists: boolean;
  sha256?: string;
  size: number;
  mtimeMs: number;
  capturedAt: string;
  source: "read" | "write" | "probe";
}

export interface PeerClaimWarning {
  sessionId: string;
  pid: number;
  role?: string;
  claimedAt: string;
}

export interface WritePreconditionResult {
  editProof?: EditProof;
  allow: boolean;
  outcome: MutationOutcome;
  code?: ConflictCode | "ALREADY_APPLIED";
  relPath?: string;
  expectedSha256?: string;
  expectedAbsent?: boolean;
  baselineSha256?: string;
  currentSha256?: string;
  interveningExternalEdit?: boolean;
  peerClaims?: PeerClaimWarning[];
  message?: string;
}

export interface ActiveSessionClaim {
  sessionId: string;
  pid: number;
  role?: string;
  relPath: string;
  claimedAt: string;
  expiresAt: number;
}

interface WorkspaceClaimsFile {
  version: 1;
  workspace: string;
  claims: ActiveSessionClaim[];
}

// A file can grow after stat. Read at most the limit plus one overflow byte.
function boundedDigest(abs: string, chunks?: Buffer[]): string | undefined {
  const fd = fs.openSync(abs, "r");
  try {
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(64 * 1024);
    let remaining = MAX_HASH_BYTES;
    while (true) {
      const count = fs.readSync(fd, buf, 0, Math.min(buf.length, remaining + 1), null);
      if (count === 0) return hash.digest("hex");
      if (count > remaining) return undefined;
      chunks?.push(Buffer.from(buf.subarray(0, count)));
      hash.update(buf.subarray(0, count));
      remaining -= count;
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function sha256String(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizeRelPath(workspace: string, filePath: string): string | null {
  const ws = path.resolve(workspace);
  const abs = path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(ws, filePath);
  if (pathEscapesRoot(abs, ws)) return null;
  const rel = path.relative(ws, abs).split(path.sep).join("/");
  if (!rel || rel === ".") return null;
  return rel;
}

function isDirectory(abs: string): boolean {
  try {
    return fs.lstatSync(abs).isDirectory();
  } catch {
    return false;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

export function captureFileBaseline(
  workspace: string,
  filePath: string,
  source: FileBaseline["source"] = "probe",
): FileBaseline | null {
  return captureVersion(workspace, filePath, source);
}

function captureVersion(
  workspace: string, filePath: string, source: FileBaseline["source"], chunks?: Buffer[],
): FileBaseline | null {
  const rel = normalizeRelPath(workspace, filePath);
  if (!rel) return null;
  const abs = path.resolve(workspace, rel);
  const capturedAt = new Date().toISOString();
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return null;
    return {
      relPath: rel,
      exists: true,
      sha256: stat.size > MAX_HASH_BYTES ? undefined : boundedDigest(abs, chunks),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      capturedAt,
      source,
    };
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return {
        relPath: rel,
        exists: false,
        size: 0,
        mtimeMs: 0,
        capturedAt,
        source,
      };
    }
    return null;
  }
}

interface EditProof {
  identity: string;
  before?: string;
  after?: string;
}

function editIdentity(args: Record<string, unknown>): string {
  return sha256String(JSON.stringify([args.old_content, args.new_content, args.replace_all === true]));
}

// Mirror the worker's literal and CRLF matches. Never infer a digest for an
// ambiguous or fuzzy match. Keep only hashes beyond this preflight.
function editProof(args: Record<string, unknown>, before: string | undefined, chunks: Buffer[]): EditProof {
  const proof = { identity: editIdentity(args), before };
  if (!before || typeof args.old_content !== "string" || typeof args.new_content !== "string") return proof;
  const original = Buffer.concat(chunks).toString("utf8");
  if (sha256String(original) !== before || !args.old_content) return proof;
  const crlf = original.includes("\r\n") && !original.replaceAll("\r\n", "").includes("\n");
  const normalize = (s: string) => crlf ? s.replace(/\r?\n/g, "\r\n") : s;
  const old = original.includes(args.old_content) ? args.old_content : normalize(args.old_content);
  const replacement = normalize(args.new_content);
  let pos = original.indexOf(old);
  if (pos < 0) return proof;
  const hash = createHash("sha256");
  let start = 0;
  let remaining = MAX_HASH_BYTES;
  const replacementBytes = Buffer.byteLength(replacement);
  while (pos >= 0) {
    const prefix = original.slice(start, pos);
    remaining -= Buffer.byteLength(prefix) + replacementBytes;
    if (remaining < 0) return proof;
    hash.update(prefix).update(replacement);
    start = pos + old.length;
    pos = original.indexOf(old, start);
    if (pos >= 0 && args.replace_all !== true) return proof;
  }
  const suffix = original.slice(start);
  if (Buffer.byteLength(suffix) > remaining) return proof;
  return { ...proof, after: hash.update(suffix).digest("hex") };
}

/**
 * Detects whether a retried mutation is ALREADY present on disk (idempotent retry safety).
 */
export function detectIdempotentRetry(
  toolName: string,
  _absPath: string,
  args: Record<string, any>,
  live: FileBaseline,
): boolean {
  if (toolName === "delete_file") {
    return !live.exists;
  }
  if (toolName === "write_file" && typeof args.content === "string") {
    if (!live.exists || !live.sha256) return false;
    return live.sha256 === sha256String(args.content);
  }

  return false;
}

export class WorkspaceConcurrencyCoordinator {
  private workspace: string;
  private sessionId: string;
  private claimsDir: string;
  private role?: string;
  private readOnly: boolean;
  private baselines = new Map<string, FileBaseline>();
  /** Tracks consecutive conflicts on `(relPath, currentDiskSha256)` to break infinite retry loops. */
  private conflictStreak = new Map<string, { diskKey: string; count: number }>();
  /** Paths whose most recent mutation ended in UNKNOWN outcome (eligible for idempotent retry detection). */
  private uncertainPaths = new Map<string, EditProof | undefined>();

  constructor(options: {
    workspace: string;
    sessionId: string;
    sessionsDir?: string;
    role?: string;
    readOnly?: boolean;
  }) {
    this.workspace = path.resolve(options.workspace);
    this.sessionId = options.sessionId;
    this.claimsDir = path.join(options.sessionsDir || defaultSessionsDir(), "workspace-claims");
    this.role = options.role;
    this.readOnly = Boolean(options.readOnly);
  }

  public setWorkspace(workspace: string): void {
    const resolved = path.resolve(workspace);
    if (resolved !== this.workspace) {
      this.releaseAllClaims();
      this.workspace = resolved;
      this.baselines.clear();
      this.conflictStreak.clear();
      this.uncertainPaths.clear();
    }
  }

  public setSessionId(sessionId: string, sessionsDir?: string): void {
    if (sessionId !== this.sessionId) {
      this.releaseAllClaims();
      this.sessionId = sessionId;
    }
    if (sessionsDir) {
      this.claimsDir = path.join(sessionsDir, "workspace-claims");
    }
  }

  public setReadOnly(readOnly: boolean): void {
    this.readOnly = readOnly;
  }

  /** Clears stale in-memory read baselines on session resume so diverged post-interruption work is not clobbered. */
  public resetBaselinesOnResume(): void {
    this.baselines.clear();
    this.conflictStreak.clear();
  }

  public getBaseline(filePath: string): FileBaseline | undefined {
    const rel = normalizeRelPath(this.workspace, filePath);
    return rel ? this.baselines.get(rel) : undefined;
  }

  /** Null proves absence. A legacy reply or a byte slice has no whole-file digest. */
  public recordWorkerVersion(filePath: string, source: "read" | "write", digest: string | null | undefined): void {
    const relPath = normalizeRelPath(this.workspace, filePath);
    if (!relPath) return;
    const verified = digest === null || (typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest));
    if (!verified && this.baselines.has(relPath)) return;
    // Do not sample disk here. A peer may already have replaced this version.
    // Size and mtime are unavailable for worker observations.
    this.baselines.set(relPath, {
      relPath, source, exists: digest !== null, sha256: verified ? digest ?? undefined : undefined,
      size: 0, mtimeMs: 0, capturedAt: new Date().toISOString(),
    });
    if (!verified) return;
    this.conflictStreak.delete(relPath);
    this.uncertainPaths.delete(relPath);
  }

  /** Record a fresh read baseline (resets any conflict retry streak for that file). */
  public recordRead(filePath: string): FileBaseline | null {
    const snap = captureFileBaseline(this.workspace, filePath, "read");
    if (!snap) return null;
    this.baselines.set(snap.relPath, snap);
    if (snap.sha256 || !snap.exists) this.uncertainPaths.delete(snap.relPath);
    this.conflictStreak.delete(snap.relPath);
    return snap;
  }

  /** Record a verified post-write baseline (clears conflict streaks & uncertain markers). */
  public recordWriteSuccess(filePath: string): FileBaseline | null {
    const snap = captureFileBaseline(this.workspace, filePath, "write");
    if (!snap) return null;
    this.baselines.set(snap.relPath, snap);
    this.conflictStreak.delete(snap.relPath);
    this.uncertainPaths.delete(snap.relPath);
    return snap;
  }

  /** Record that a mutation had an uncertain/unknown outcome so the next retry checks idempotency first. */
  public recordUncertainOutcome(filePath: string, request?: WritePreconditionResult): void {
    const rel = normalizeRelPath(this.workspace, filePath);
    if (rel) this.uncertainPaths.set(rel, request?.relPath === rel ? request.editProof : undefined);
  }

  /**
   * Evaluates optimistic concurrency preconditions before dispatching a file mutation.
   * Preserves non-overlapping hunk edits on `edit_file`/`patch_file` while refusing stale whole-file
   * overwrites, stale deletes, concurrent creates, and infinite conflict retry loops.
   */
  public prepareWrite(
    toolName: string,
    filePath: string,
    args: Record<string, any>,
    options: { isRetry?: boolean } = {},
  ): WritePreconditionResult {
    const rel = normalizeRelPath(this.workspace, filePath);
    if (!rel) return { allow: true, outcome: "NOT_APPLIED" };
    const abs = path.resolve(this.workspace, rel);
    const chunks = toolName === "edit_file" ? [] as Buffer[] : undefined;
    const live = captureVersion(this.workspace, abs, "probe", chunks);
    const baseline = this.baselines.get(rel);
    const retry = options.isRetry || this.uncertainPaths.has(rel);
    const prior = this.uncertainPaths.get(rel);
    const sameEdit = toolName === "edit_file" && prior && prior.identity === editIdentity(args);
    if (retry && toolName === "edit_file" && (sameEdit || !prior || options.isRetry)) {
      if (!sameEdit || !live?.sha256 || !prior.after ||
          (live.sha256 !== prior.after && live.sha256 !== prior.before)) {
        return {
          allow: false, outcome: "UNKNOWN", relPath: rel,
          message: `UNKNOWN: Cannot verify whether this edit of '${rel}' landed. Inspect the file before continuing.`,
        };
      }
    }
    const destructive = toolName === "write_file" || toolName === "delete_file";
    if (!live) {
      // Directory deletion has a separate worker contract. Never allow a
      // directory to replace a previously observed file or missing path.
      if (!destructive || (!baseline && toolName === "delete_file" && isDirectory(abs))) {
        return { allow: true, outcome: "NOT_APPLIED", relPath: rel };
      }
      return {
        allow: false, outcome: "CONFLICTED", code: "CONFLICT_STALE_READ", relPath: rel,
        message: `CONFLICT_STALE_READ: Cannot verify the current file at '${rel}'.`,
      };
    }
    const diskKey = live.exists ? (live.sha256 || `size:${live.size}`) : "ABSENT";
    const peerClaims = this.getPeerClaims(rel);

    // 1. Idempotent retry check after an uncertain/unknown outcome or explicit retry
    if (retry) {
      if ((sameEdit && live.sha256 === prior.after) || detectIdempotentRetry(toolName, abs, args, live)) {
        this.recordWorkerVersion(abs, "write", live.exists ? live.sha256 : null);
        return {
          allow: false,
          outcome: "ALREADY_APPLIED",
          code: "ALREADY_APPLIED",
          relPath: rel,
          currentSha256: live.sha256,
          peerClaims,
          message: `ALREADY_APPLIED: The intended ${toolName} mutation on '${rel}' is already present on disk (verified current_sha256=${live.sha256 ?? "absent"}). Skipped duplicate write.`,
        };
      }
    }

    // 2. Anti-retry-loop guard against repeated conflicts on the same unchanged disk state
    const streak = this.conflictStreak.get(rel);
    if (streak && streak.diskKey === diskKey && streak.count >= MAX_CONSECUTIVE_CONFLICTS) {
      return {
        allow: false,
        outcome: "CONFLICTED",
        code: "CONFLICT_RETRY_LIMIT",
        relPath: rel,
        baselineSha256: baseline?.sha256,
        currentSha256: live.sha256,
        peerClaims,
        message: `CONFLICT_RETRY_LIMIT: '${rel}' conflicted ${streak.count} times against unchanged disk state (${diskKey.slice(0, 12)}). Stop retrying stale edits; call read_file('${rel}') to inspect the current file or ask the operator how to resolve the conflict.`,
      };
    }

    // 3. Explicit caller-supplied precondition (if any)
    if (typeof args.expected_sha256 === "string" && args.expected_sha256.trim()) {
      const exp = args.expected_sha256.trim();
      if (!live.exists || live.sha256 !== exp) {
        this.bumpConflictStreak(rel, diskKey);
        return {
          allow: false,
          outcome: "CONFLICTED",
          code: !live.exists ? "CONFLICT_CONCURRENT_DELETE" : "CONFLICT_STALE_READ",
          relPath: rel,
          baselineSha256: exp,
          currentSha256: live.sha256,
          peerClaims,
          message: `CONFLICT_STALE_READ: '${rel}' changed since expected baseline (expected_sha256=${exp.slice(0, 12)}, current_sha256=${live.sha256?.slice(0, 12) ?? "absent"}). No changes written; re-read the file first.`,
        };
      }
    }

    // A matching expected_sha256 is the caller's baseline. Otherwise an existing file this process has not read
    // must not be mutated: resume clears the map, and a missing entry is not permission to overwrite.
    const explicitHash = typeof args.expected_sha256 === "string" && args.expected_sha256.trim().length > 0;
    if (!explicitHash && !baseline && live.exists && (toolName === "write_file" || toolName === "delete_file" || toolName === "edit_file" || toolName === "patch_file")) {
      return {
        allow: false,
        outcome: "CONFLICTED",
        code: "CONFLICT_NO_BASELINE",
        relPath: rel,
        currentSha256: live.sha256,
        peerClaims,
        message: `CONFLICT_NO_BASELINE: '${rel}' has no read baseline in this process (current_sha256=${live.sha256?.slice(0, 12) ?? "absent"}). No changes written; re-read the file first.`,
      };
    }

    const interveningExternalEdit = Boolean(
      baseline &&
      ((baseline.exists !== live.exists) || (baseline.exists && live.exists && baseline.sha256 && live.sha256 && baseline.sha256 !== live.sha256)),
    );

    if (destructive && live.exists && !live.sha256) {
      return {
        allow: false, outcome: "CONFLICTED", code: "CONFLICT_STALE_READ", relPath: rel, peerClaims,
        message: `CONFLICT_STALE_READ: Cannot verify '${rel}' within the ${MAX_HASH_BYTES}-byte limit.`,
      };
    }
    if (destructive && baseline?.exists && !baseline.sha256) {
      return {
        allow: false, outcome: "CONFLICTED", code: "CONFLICT_STALE_READ", relPath: rel, peerClaims,
        message: `CONFLICT_STALE_READ: No whole-file version was established for '${rel}'. Read the full file before modifying it.`,
      };
    }

    // 4. Whole-file overwrite & create protection (`write_file`)
    if (toolName === "write_file") {
      if (baseline && !baseline.exists && live.exists) {
        this.bumpConflictStreak(rel, diskKey);
        return {
          allow: false,
          outcome: "CONFLICTED",
          code: "CONFLICT_CONCURRENT_CREATE",
          relPath: rel,
          currentSha256: live.sha256,
          peerClaims,
          message: `CONFLICT_CONCURRENT_CREATE: '${rel}' did not exist when Nexus last checked, but was created by another actor (current_sha256=${live.sha256?.slice(0, 12)}). Preserved external file; call read_file('${rel}') before modifying.`,
        };
      }
      if (baseline && baseline.exists && !live.exists) {
        this.bumpConflictStreak(rel, diskKey);
        return {
          allow: false,
          outcome: "CONFLICTED",
          code: "CONFLICT_CONCURRENT_DELETE",
          relPath: rel,
          baselineSha256: baseline.sha256,
          peerClaims,
          message: `CONFLICT_CONCURRENT_DELETE: '${rel}' was deleted or moved by another actor after Nexus read it (expected_sha256=${baseline.sha256?.slice(0, 12)}). Re-check workspace state before recreating.`,
        };
      }
      if (baseline && baseline.exists && live.exists && baseline.sha256 && live.sha256 && baseline.sha256 !== live.sha256) {
        this.bumpConflictStreak(rel, diskKey);
        return {
          allow: false,
          outcome: "CONFLICTED",
          code: "CONFLICT_STALE_READ",
          relPath: rel,
          baselineSha256: baseline.sha256,
          currentSha256: live.sha256,
          interveningExternalEdit: true,
          peerClaims,
          message: `CONFLICT_STALE_READ: '${rel}' was modified by another actor after Nexus last read/wrote it (expected_sha256=${baseline.sha256.slice(0, 12)}, current_sha256=${live.sha256.slice(0, 12)}). Refused whole-file overwrite to preserve concurrent edits. Re-read '${rel}' and apply targeted changes with edit_file or patch_file.`,
        };
      }
      return {
        allow: true,
        outcome: "NOT_APPLIED",
        relPath: rel,
        expectedSha256: live.exists ? live.sha256 : undefined,
        expectedAbsent: !live.exists ? true : undefined,
        baselineSha256: baseline?.sha256,
        currentSha256: live.sha256,
        peerClaims,
      };
    }

    // 5. Stale delete protection (`delete_file`)
    if (toolName === "delete_file") {
      // A delete has no expected_absent worker guard. Dispatching here
      // could remove a file created after the absence check.
      if (!live.exists) {
        return {
          allow: false, outcome: "CONFLICTED", code: "CONFLICT_CONCURRENT_DELETE", relPath: rel, peerClaims,
          message: `CONFLICT_CONCURRENT_DELETE: Path does not exist: ${rel}`,
        };
      }
      if (baseline && !baseline.exists && live.exists) {
        this.bumpConflictStreak(rel, diskKey);
        return {
          allow: false, outcome: "CONFLICTED", code: "CONFLICT_STALE_DELETE", relPath: rel, peerClaims,
          currentSha256: live.sha256,
          message: `CONFLICT_STALE_DELETE: '${rel}' was created after Nexus observed absence. Read it before deleting.`,
        };
      }
      if (baseline && baseline.exists && live.exists && baseline.sha256 && live.sha256 && baseline.sha256 !== live.sha256) {
        this.bumpConflictStreak(rel, diskKey);
        return {
          allow: false,
          outcome: "CONFLICTED",
          code: "CONFLICT_STALE_DELETE",
          relPath: rel,
          baselineSha256: baseline.sha256,
          currentSha256: live.sha256,
          interveningExternalEdit: true,
          peerClaims,
          message: `CONFLICT_STALE_DELETE: '${rel}' was modified by another actor after Nexus last read it (expected_sha256=${baseline.sha256.slice(0, 12)}, current_sha256=${live.sha256.slice(0, 12)}). Refused deletion to preserve concurrent edits.`,
        };
      }
      return {
        allow: true,
        outcome: "NOT_APPLIED",
        relPath: rel,
        expectedSha256: live.exists ? live.sha256 : undefined,
        baselineSha256: baseline?.sha256,
        currentSha256: live.sha256,
        peerClaims,
      };
    }

    // 6. Targeted hunk mutation (`edit_file` / `patch_file`):
    // Allow independent edits to non-overlapping hunks on disk while guarding exact pre-rename TOCTOU!
    if (baseline && baseline.exists && !live.exists) {
      this.bumpConflictStreak(rel, diskKey);
      return {
        allow: false,
        outcome: "CONFLICTED",
        code: "CONFLICT_CONCURRENT_DELETE",
        relPath: rel,
        baselineSha256: baseline.sha256,
        peerClaims,
        message: `CONFLICT_CONCURRENT_DELETE: '${rel}' was deleted or moved by another actor after Nexus read it (expected_sha256=${baseline.sha256?.slice(0, 12)}).`,
      };
    }

    return {
      ...(chunks ? { editProof: editProof(args, live.sha256, chunks) } : {}),
      allow: true,
      outcome: "NOT_APPLIED",
      relPath: rel,
      expectedSha256: live.exists ? live.sha256 : undefined,
      baselineSha256: baseline?.sha256,
      currentSha256: live.sha256,
      interveningExternalEdit,
      peerClaims,
    };
  }

  /**
   * Classifies a failed edit/patch execution so overlapping concurrent edits produce a structured
   * `CONFLICT_HUNK_OVERLAP` / `CONFLICT_TOCTOU` result rather than a generic mismatch error.
   */
  public classifyWriteFailure(
    toolName: string,
    filePath: string,
    precondition: WritePreconditionResult,
    rawError: string,
  ): { outcome: MutationOutcome; code?: ConflictCode; enrichedError: string } {
    const rel = precondition.relPath || normalizeRelPath(this.workspace, filePath) || filePath;
    const live = captureFileBaseline(this.workspace, filePath, "probe");
    const diskKey = live?.exists ? (live.sha256 || `size:${live.size}`) : "ABSENT";

    if (rawError.includes("PARTIAL_WRITE_DETECTED")) {
      this.recordUncertainOutcome(filePath, precondition);
      return { outcome: "PARTIALLY_APPLIED", code: "PARTIAL_WRITE_DETECTED", enrichedError: rawError };
    }
    if (rawError.includes("CONFLICT_TOCTOU")) {
      this.bumpConflictStreak(rel, diskKey);
      return { outcome: "CONFLICTED", code: "CONFLICT_TOCTOU", enrichedError: rawError };
    }
    if (
      (toolName === "edit_file" || toolName === "patch_file") &&
      precondition.interveningExternalEdit &&
      /Could not find exact text match|Hunk failed to match context|No exact match/i.test(rawError)
    ) {
      this.bumpConflictStreak(rel, diskKey);
      const enriched =
        `CONFLICT_HUNK_OVERLAP: '${rel}' was modified by another actor after Nexus read it ` +
        `(read_sha256=${precondition.baselineSha256?.slice(0, 12) ?? "unknown"}, current_sha256=${live?.sha256?.slice(0, 12) ?? "unknown"}), ` +
        `and the target hunk no longer matches. Both sides were preserved (no write occurred). ` +
        `Call read_file('${rel}') to refresh your baseline and re-apply only against the current content.\nDetail: ${rawError}`;
      return { outcome: "CONFLICTED", code: "CONFLICT_HUNK_OVERLAP", enrichedError: enriched };
    }
    return { outcome: "NOT_APPLIED", enrichedError: rawError };
  }

  private bumpConflictStreak(rel: string, diskKey: string): void {
    const prev = this.conflictStreak.get(rel);
    if (prev && prev.diskKey === diskKey) {
      prev.count += 1;
    } else {
      this.conflictStreak.set(rel, { diskKey, count: 1 });
    }
  }

  // --- Advisory Cross-Session File Claims (private state dir, never inside workspace) ---

  private claimsFilePath(): string {
    const wsHash = createHash("sha256").update(this.workspace).digest("hex").slice(0, 24);
    return path.join(this.claimsDir, `${wsHash}.json`);
  }

  private readClaimsLocked(file: string): WorkspaceClaimsFile {
    const now = Date.now();
    if (!fs.existsSync(file)) {
      return { version: 1, workspace: this.workspace, claims: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<WorkspaceClaimsFile>;
      const claims = Array.isArray(parsed.claims)
        ? parsed.claims.filter(
            (c): c is ActiveSessionClaim =>
              Boolean(c) &&
              typeof c.sessionId === "string" &&
              typeof c.relPath === "string" &&
              typeof c.pid === "number" &&
              typeof c.expiresAt === "number" &&
              c.expiresAt > now &&
              isProcessAlive(c.pid),
          )
        : [];
      return { version: 1, workspace: this.workspace, claims };
    } catch {
      return { version: 1, workspace: this.workspace, claims: [] };
    }
  }

  /** Returns active advisory claims by OTHER live Nexus sessions on `relPath`. */
  public getPeerClaims(relPath: string): PeerClaimWarning[] {
    try {
      const file = this.claimsFilePath();
      if (!fs.existsSync(file)) return [];
      const data = this.readClaimsLocked(file);
      return data.claims
        .filter((c) => c.relPath === relPath && c.sessionId !== this.sessionId)
        .map((c) => ({ sessionId: c.sessionId, pid: c.pid, role: c.role, claimedAt: c.claimedAt }));
    } catch {
      return [];
    }
  }

  /** Publishes an advisory claim for this session on `filePath` (no-op in read-only mode). */
  public claimPath(filePath: string): PeerClaimWarning[] {
    if (this.readOnly) return [];
    const rel = normalizeRelPath(this.workspace, filePath);
    if (!rel) return [];
    try {
      ensurePrivateDir(this.claimsDir);
      const file = this.claimsFilePath();
      return withStateStoreGuard(this.claimsDir, () => {
        const data = this.readClaimsLocked(file);
        const peers = data.claims
          .filter((c) => c.relPath === rel && c.sessionId !== this.sessionId)
          .map((c) => ({ sessionId: c.sessionId, pid: c.pid, role: c.role, claimedAt: c.claimedAt }));
        const now = Date.now();
        const filtered = data.claims.filter((c) => !(c.relPath === rel && c.sessionId === this.sessionId));
        filtered.push({
          sessionId: this.sessionId,
          pid: process.pid,
          ...(this.role ? { role: this.role } : {}),
          relPath: rel,
          claimedAt: new Date(now).toISOString(),
          expiresAt: now + ADVISORY_CLAIM_TTL_MS,
        });
        writePrivateFile(file, JSON.stringify({ version: 1, workspace: this.workspace, claims: filtered }, null, 2));
        return peers;
      });
    } catch {
      return [];
    }
  }

  public releasePath(filePath: string): void {
    if (this.readOnly) return;
    const rel = normalizeRelPath(this.workspace, filePath);
    if (!rel) return;
    try {
      const file = this.claimsFilePath();
      if (!fs.existsSync(file)) return;
      withStateStoreGuard(this.claimsDir, () => {
        const data = this.readClaimsLocked(file);
        const remaining = data.claims.filter((c) => !(c.relPath === rel && c.sessionId === this.sessionId));
        writePrivateFile(file, JSON.stringify({ version: 1, workspace: this.workspace, claims: remaining }, null, 2));
      });
    } catch {}
  }

  public releaseAllClaims(): void {
    if (this.readOnly) return;
    try {
      const file = this.claimsFilePath();
      if (!fs.existsSync(file)) return;
      withStateStoreGuard(this.claimsDir, () => {
        const data = this.readClaimsLocked(file);
        const remaining = data.claims.filter((c) => c.sessionId !== this.sessionId);
        writePrivateFile(file, JSON.stringify({ version: 1, workspace: this.workspace, claims: remaining }, null, 2));
      });
    } catch {}
  }
}

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { approvalReview } from "../approval_review.js";
import { describeChange, type FileSnapshot } from "../file_diff.js";
import { toolSubject } from "../protocol.js";
import { ensurePrivateDir, appendPrivateFile } from "./durable_file.js";
import { redactForPersistence } from "./persistence_protection.js";
import { withStateStoreGuard } from "./state_store_guard.js";

/** Maximum serialized UTF-8 byte length (including trailing newline) for a single `.approvals.jsonl` record. */
export const MAX_DENIED_APPROVAL_RECORD_BYTES = 64 * 1024;
const MAX_HASHABLE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TARGET_PATH_CHARS = 1024;

export interface DeniedApprovalRecord {
  approvalId: string;
  turnId: string;
  callId: string;
  actor: "agent" | "subagent";
  subagentProfile?: string;
  tool: string;
  targetPath: string;
  decision: "denied";
  decidedAt: string;
  beforeSha256?: string;
  proposedDiffPreview?: string;
  truncated: boolean;
}

export interface SessionApprovalSink {
  sessionId: string;
  sessionsDir: string;
  seq: number;
}

export function isValidSessionPersistenceId(sessionId: unknown): sessionId is string {
  return (
    typeof sessionId === "string"
    && /^[A-Za-z0-9._-]{1,160}$/.test(sessionId)
    && sessionId !== "."
    && sessionId !== ".."
    && sessionId !== "index"
    && sessionId !== "index.json"
  );
}

export function deniedApprovalsPath(sessionsDir: string, sessionId: string): string {
  if (!isValidSessionPersistenceId(sessionId)) {
    throw new Error(`Invalid session identifier: ${JSON.stringify(String(sessionId))}`);
  }
  return path.join(sessionsDir, `${sessionId}.approvals.jsonl`);
}

/**
 * Computes SHA-256 of an existing regular file strictly confined inside `workspace`.
 * Returns undefined when the target does not exist, is not a regular file, exceeds the hash cap, or resolves outside `workspace`.
 */
export function computeConfinedBeforeSha256(workspace: string, rawPath: unknown): string | undefined {
  if (typeof rawPath !== "string" || !rawPath.trim()) return undefined;
  let root: string;
  try {
    root = fs.realpathSync(workspace);
  } catch {
    return undefined;
  }
  const lexical = path.resolve(root, rawPath);
  if (!fs.existsSync(lexical)) return undefined;
  try {
    const resolved = fs.realpathSync(lexical);
    if (resolved === root || !resolved.startsWith(root + path.sep)) return undefined;
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size > MAX_HASHABLE_FILE_BYTES) return undefined;
    return createHash("sha256").update(fs.readFileSync(resolved)).digest("hex");
  } catch {
    return undefined;
  }
}

export function extractApprovalTargetPath(tool: string, args: Record<string, unknown>): string {
  const candidate = args?.path ?? args?.file_path ?? args?.target_file;
  if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  return toolSubject(args ?? {}, tool);
}

export function buildProposedDiffPreview(
  tool: string,
  args: Record<string, unknown>,
  workspace: string,
): { preview: string; truncated: boolean } {
  const review = approvalReview(tool, args, workspace);
  switch (review.kind) {
    case "change": {
      const before: FileSnapshot = review.before === null ? { state: "absent" } : { state: "text", content: review.before };
      const after: FileSnapshot = { state: "text", content: review.after };
      const change = describeChange(review.path || "target", before, after);
      if (change?.diff) return { preview: change.diff, truncated: review.truncated };
      return { preview: review.after, truncated: review.truncated };
    }
    case "patch":
      return { preview: review.patch, truncated: review.truncated };
    case "command":
      return { preview: review.command, truncated: false };
    case "verifier":
      return {
        preview: [review.command, review.script, review.detail].filter((part): part is string => Boolean(part)).join("\n"),
        truncated: false,
      };
    case "args":
      return { preview: review.text, truncated: review.truncated };
  }
}

/** Avoid cutting halfway through an irreversible `[REDACTED:...]` token when bounding a string. */
function trimPreservingRedactionTokens(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  let sliced = chars.slice(0, Math.max(0, maxChars)).join("");
  const lastOpen = sliced.lastIndexOf("[REDACTED:");
  if (lastOpen >= 0 && sliced.indexOf("]", lastOpen) === -1) {
    sliced = sliced.slice(0, lastOpen);
  }
  return sliced;
}

export interface BuildDeniedApprovalInput {
  approvalId: string;
  turnId: string;
  callId: string;
  actor: "agent" | "subagent";
  subagentProfile?: string;
  tool: string;
  args: Record<string, unknown>;
  workspace: string;
  retainDeniedDiffs?: boolean;
  decidedAt?: string;
}

export function buildDeniedApprovalRecord(input: BuildDeniedApprovalInput): {
  record: DeniedApprovalRecord;
  serializedLine: string;
} {
  const retainDiffs = input.retainDeniedDiffs !== false;
  const rawTarget = extractApprovalTargetPath(input.tool, input.args);
  let redactedTarget = String(redactForPersistence(rawTarget));
  let truncated = false;
  if (redactedTarget.length > MAX_TARGET_PATH_CHARS) {
    redactedTarget = trimPreservingRedactionTokens(redactedTarget, MAX_TARGET_PATH_CHARS);
    truncated = true;
  }

  const fileArg = input.args?.path ?? input.args?.file_path ?? input.args?.target_file;
  const beforeSha256 = computeConfinedBeforeSha256(input.workspace, fileArg);

  let proposedDiffPreview: string | undefined;
  if (retainDiffs) {
    const built = buildProposedDiffPreview(input.tool, input.args, input.workspace);
    proposedDiffPreview = String(redactForPersistence(built.preview));
    if (built.truncated) truncated = true;
  }

  const assemble = (preview: string | undefined, isTruncated: boolean): DeniedApprovalRecord => ({
    approvalId: input.approvalId,
    turnId: input.turnId,
    callId: input.callId,
    actor: input.actor,
    ...(input.actor === "subagent" && input.subagentProfile ? { subagentProfile: input.subagentProfile } : {}),
    tool: input.tool,
    targetPath: redactedTarget,
    decision: "denied",
    decidedAt: input.decidedAt ?? new Date().toISOString(),
    ...(beforeSha256 ? { beforeSha256 } : {}),
    ...(preview !== undefined ? { proposedDiffPreview: preview } : {}),
    truncated: isTruncated,
  });

  let record = assemble(proposedDiffPreview, truncated);
  let serializedLine = `${JSON.stringify(record)}\n`;

  if (Buffer.byteLength(serializedLine, "utf8") > MAX_DENIED_APPROVAL_RECORD_BYTES && proposedDiffPreview !== undefined) {
    truncated = true;
    const codepoints = Array.from(proposedDiffPreview);
    let low = 0;
    let high = codepoints.length;
    let best = "";
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = trimPreservingRedactionTokens(codepoints.slice(0, mid).join(""), mid);
      const candidateLine = `${JSON.stringify(assemble(candidate, true))}\n`;
      if (Buffer.byteLength(candidateLine, "utf8") <= MAX_DENIED_APPROVAL_RECORD_BYTES) {
        best = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    record = assemble(best, true);
    serializedLine = `${JSON.stringify(record)}\n`;
  }

  return { record, serializedLine };
}

export function appendDeniedApprovalRecord(
  sessionsDir: string,
  sessionId: string,
  input: BuildDeniedApprovalInput,
): DeniedApprovalRecord | undefined {
  if (!isValidSessionPersistenceId(sessionId)) return undefined;
  const { record, serializedLine } = buildDeniedApprovalRecord(input);
  if (Buffer.byteLength(serializedLine, "utf8") > MAX_DENIED_APPROVAL_RECORD_BYTES) return undefined;
  const file = deniedApprovalsPath(sessionsDir, sessionId);
  withStateStoreGuard(sessionsDir, () => {
    ensurePrivateDir(sessionsDir);
    appendPrivateFile(file, serializedLine);
  });
  return record;
}

export function readDeniedApprovalRecords(sessionsDir: string, sessionId: string): DeniedApprovalRecord[] {
  if (!isValidSessionPersistenceId(sessionId)) return [];
  const file = deniedApprovalsPath(sessionsDir, sessionId);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return [];
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const records: DeniedApprovalRecord[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<DeniedApprovalRecord>;
      if (
        parsed
        && typeof parsed === "object"
        && parsed.decision === "denied"
        && typeof parsed.approvalId === "string"
        && typeof parsed.callId === "string"
        && typeof parsed.tool === "string"
        && typeof parsed.targetPath === "string"
      ) {
        records.push(parsed as DeniedApprovalRecord);
      }
    } catch {
      // Ignore malformed or torn trailing line
    }
  }
  return records;
}

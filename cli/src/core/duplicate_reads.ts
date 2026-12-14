import fs from "node:fs";
import path from "node:path";
import type { ToolCall } from "../types.js";
import { READ_ONLY_TOOLS } from "./agent_support.js";
import { isSafeReadOnlyCommand } from "./authority.js";
import { actionKind } from "./execution_tracking.js";
import { callKey } from "./repeated_calls.js";
import { DUPLICATE_READ, STOP_READING } from "./duplicate_message.js";

function isRead(name: string, args: string): boolean {
  if (name !== "run_command") return READ_ONLY_TOOLS.has(name);
  try {
    const command = JSON.parse(args)?.command;
    return typeof command === "string" && /^\s*(cat|head|tail|grep|rg|wc)\s/.test(command)
      && isSafeReadOnlyCommand(command);
  } catch {
    return false;
  }
}

const FINGERPRINT_PATHS = 16;
const PATH_ARGUMENTS = ["path", "file_path", "paths", "files", "dir", "directory"];

/**
 * What a read depends on that the agent did not change itself. A repeat of the same call is a duplicate only while this
 * is the same: a log that a background job appended to, or a file an editor rewrote, makes the same call a new read.
 * Reads of named files and directories are judged by their size and modification time; a read with no file operand
 * (`git_status`, a search) by the workspace state identity.
 */
export function readFingerprint(call: ToolCall, workspace: string, stateIdentity: () => string): string {
  const { name, arguments: raw } = call.function;
  const candidates: string[] = [];
  try {
    const args = JSON.parse(raw);
    if (name === "run_command") {
      for (const token of String(args?.command ?? "").split(/\s+/).slice(1)) {
        const operand = token.replace(/^["']|["']$/g, "");
        if (operand && !operand.startsWith("-")) candidates.push(operand);
      }
    } else {
      for (const key of PATH_ARGUMENTS) {
        const value = args?.[key];
        if (typeof value === "string") candidates.push(value);
        else if (Array.isArray(value)) candidates.push(...value.filter((entry): entry is string => typeof entry === "string"));
      }
    }
  } catch { /* an unreadable argument string has no operands */ }
  const stats: string[] = [];
  for (const candidate of candidates.slice(0, FINGERPRINT_PATHS)) {
    try {
      const info = fs.statSync(path.resolve(workspace, candidate));
      stats.push(`${candidate}:${info.size}:${info.mtimeMs}`);
    } catch { /* not a file: a pattern, a missing path */ }
  }
  return stats.length ? stats.join("|") : stateIdentity();
}

/** One instance per operator prompt. Reserve synchronously so parallel reads cannot race. */
export class DuplicateReads {
  private readonly seen = new Map<string, string>();
  /** The key each reserved read was stored under, so a failed call releases exactly its own reservation. */
  private readonly keyOf = new Map<string, string>();
  private consecutive = 0;

  reset(): void {
    this.seen.clear();
    this.keyOf.clear();
    this.consecutive = 0;
  }

  /** Compaction can remove or truncate a result while retaining a summary of it. */
  retain(presentCalls: ReadonlySet<string>): void {
    for (const [key, id] of this.seen) {
      if (!presentCalls.has(id)) { this.seen.delete(key); this.keyOf.delete(id); }
    }
  }

  /** `fingerprint` is asked for only by a read: see `readFingerprint`. */
  before(call: ToolCall, fingerprint: () => string = () => ""): string | undefined {
    const { name, arguments: args } = call.function;
    if (isRead(name, args)) {
      const key = callKey(name, args) + "\u0000" + fingerprint();
      if (this.seen.has(key)) {
        return ++this.consecutive === 1 ? DUPLICATE_READ : STOP_READING;
      }
      this.seen.set(key, call.id);
      this.keyOf.set(call.id, key);
    } else {
      const kind = actionKind(name);
      // Unknown commands and external tools may have side effects even if they fail.
      if (kind === "mutate" || kind === "external") this.reset();
    }
    this.consecutive = 0;
    return undefined;
  }

  failed(call: ToolCall): void {
    const key = this.keyOf.get(call.id);
    if (key !== undefined && this.seen.get(key) === call.id) this.seen.delete(key);
    this.keyOf.delete(call.id);
  }
}

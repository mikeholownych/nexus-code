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

/** One instance per operator prompt. Reserve synchronously so parallel reads cannot race. */
export class DuplicateReads {
  private readonly seen = new Map<string, string>();
  private consecutive = 0;

  reset(): void {
    this.seen.clear();
    this.consecutive = 0;
  }

  /** Compaction can remove or truncate a result while retaining a summary of it. */
  retain(presentCalls: ReadonlySet<string>): void {
    for (const [key, id] of this.seen) {
      if (!presentCalls.has(id)) this.seen.delete(key);
    }
  }

  before(call: ToolCall): string | undefined {
    const { name, arguments: args } = call.function;
    if (isRead(name, args)) {
      const key = callKey(name, args);
      if (this.seen.has(key)) {
        return ++this.consecutive === 1 ? DUPLICATE_READ : STOP_READING;
      }
      this.seen.set(key, call.id);
    } else {
      const kind = actionKind(name);
      // Unknown commands and external tools may have side effects even if they fail.
      if (kind === "mutate" || kind === "external") this.reset();
    }
    this.consecutive = 0;
    return undefined;
  }

  failed(call: ToolCall): void {
    this.seen.delete(callKey(call.function.name, call.function.arguments));
  }
}

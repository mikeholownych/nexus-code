import { operatorConfigHome } from "../config.js";
import { executeMemoryCommand } from "../memory_command.js";
import { isWorkspaceTrusted } from "../workspace_trust.js";
import { reply, type SlashContext, type SlashOutcome } from "./catalog.js";

/** `/memory`: bounded durable-memory inspection and explicit operator edits. Never exposed as a model tool. */
export function memory({ host, args }: SlashContext): SlashOutcome {
  const config = host.app.getConfig();
  const readOnly = Boolean(config.readOnly) || host.mode() === "read-only" || config.approvalMode === "read-only";
  const result = executeMemoryCommand(args, {
    workspace: config.workspace,
    homeDir: operatorConfigHome(),
    trusted: isWorkspaceTrusted(config.workspace, readOnly),
    readOnly,
    sessionId: host.sessionId(),
    ...(config.dryRun ? { dryRun: true } : {}),
  });
  if (result.mutated) {
    try {
      const agent = host.app.getAgent() as { refreshMemoryPromptSection?: () => void };
      agent.refreshMemoryPromptSection?.();
    } catch {
      // The next request rebuilds the memory projection from the stores regardless.
    }
  }
  return reply("memory", result.output, result.success);
}

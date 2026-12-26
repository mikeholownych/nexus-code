import { operatorConfigHome } from "../config.js";
import { executeMemoryCommand, safeText } from "../memory_command.js";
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
  const problem = (host.app.getAgent() as { getMemoryMirrorProblem?: () => string | undefined } | undefined)?.getMemoryMirrorProblem?.();
  const json = args.split(/\s+/).includes("--json");
  return reply("memory", problem && !json ? `${result.output}\n! The working-memory file could not be updated (${safeText(problem)}). The saved session is unaffected.` : result.output, result.success);
}

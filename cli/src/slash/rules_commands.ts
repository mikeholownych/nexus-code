import { operatorConfigHome } from "../config.js";
import { isWorkspaceTrusted } from "../workspace_trust.js";
import { executeRulesCommand } from "../rules/command.js";
import { reply, type SlashContext, type SlashOutcome } from "./catalog.js";

/** `/rules`: read-only inspection of resolved Markdown rules, scopes, checks and budget. */
export function rules({ host, args }: SlashContext): SlashOutcome {
  const config = host.app.getConfig();
  const result = executeRulesCommand(args, {
    workspace: config.workspace,
    homeDir: operatorConfigHome(),
    trusted: isWorkspaceTrusted(config.workspace),
    ...(config.rules ? { config: config.rules } : {}),
    ...(config.rulesConfigError ? { configError: config.rulesConfigError } : {}),
  });
  return reply("rules", result.output, result.success);
}

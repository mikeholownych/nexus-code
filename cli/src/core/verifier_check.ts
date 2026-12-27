/**
 * BG-1/BG-2: what the operator's verifier command must look like. Shared by every place a verifier is accepted (a job
 * submission, a schedule at add and at fire, and the runner when it reads a request), so no route is looser than another.
 */
import * as os from "node:os";
import * as path from "node:path";
import { SecurityManager, splitSubcommands } from "../security.js";
import { decideCommand, describePrefix, NO_COMMAND_RULES, readCommandRulesFile, type CommandRuleSet } from "./command_rules.js";
import { decideManagedCommand, type EffectivePolicy } from "./managed_policy.js";

/** The operator's command rules; a file that does not load is ignored, as every command ignores it. */
export function operatorCommandRules(): CommandRuleSet {
  try {
    return readCommandRulesFile(path.join(os.homedir(), ".config", "nexus", "command_rules.json"));
  } catch {
    return NO_COMMAND_RULES; // The agent tells the operator about the broken file; the approval policy still applies.
  }
}

export type CommandGate = { readonly decision: "none"; readonly message?: undefined } | { readonly decision: "forbidden" | "prompt"; readonly message: string };

/** What managed policy and the operator's command rules say about a command Nexus was asked to run by a file. The stricter one decides. */
export function commandGate(policy: EffectivePolicy, rules: CommandRuleSet, command: string): CommandGate {
  const managed = decideManagedCommand(policy, splitSubcommands(command));
  const operator = decideCommand(rules, command);
  if (managed.decision === "forbidden") return { decision: "forbidden", message: managed.message };
  if (operator?.decision === "forbidden") return { decision: "forbidden", message: `The operator's command rule ${operator.rule.index} forbids it (${describePrefix(operator.rule)}).` };
  if (managed.decision === "prompt") return { decision: "prompt", message: managed.message };
  if (operator?.decision === "prompt") return { decision: "prompt", message: `The operator's command rule ${operator.rule.index} asks before it runs (${describePrefix(operator.rule)}).` };
  return { decision: "none" };
}

/**
 * Why the operator's verifier command may not be used, or undefined. An unattended run starts this one command without
 * asking (the operator chose it), so it is held to what an interactive command is: bounded, one line, not on the
 * security tripwire list, and not forbidden by the operator's own command rules. Checked when a job or schedule is made
 * and again each time a schedule fires, because a schedule record is a file on disk.
 */
export function verifierProblem(workspace: string, verifier: string | null): string | undefined {
  if (verifier === null) return undefined;
  if (!verifier.trim() || verifier.length > 2000 || /[\0\r\n]/.test(verifier)) return "the verifier must be one command line of at most 2000 characters";
  const blocked = new SecurityManager(workspace).isCommandBlocked(verifier);
  if (blocked.blocked) return `the verifier command is refused by the security policy: ${blocked.reason ?? "blocked"}`;
  const verdict = decideCommand(operatorCommandRules(), verifier);
  if (verdict?.decision === "forbidden") return "the verifier command is forbidden by your command rules";
  return undefined;
}

/*
 * Read-only `/rules` inspection handler shared by the REPL and sidecar. It never writes, trusts, or executes checks.
 */
import type { RuleFs } from "./discovery.js";
import type { RulesConfig } from "./config.js";
import type { WorkflowStage } from "./scope.js";
import { resolveRules, type RulesEntry, type RulesResolution } from "./projection.js";
import { redactSecrets } from "../ui.js";

export interface RulesCommandOptions {
  readonly workspace: string;
  readonly homeDir: string;
  readonly trusted?: boolean;
  readonly config?: RulesConfig;
  readonly fs?: RuleFs;
  readonly isIgnoredLocal?: (relPath: string) => boolean | undefined;
  readonly allowLocalOutsideGit?: boolean;
}

export interface RulesCommandResult {
  readonly success: boolean;
  readonly output: string;
}

function tokenize(input: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (const char of input) {
    if (escaped) {
      cur += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      else cur += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      continue;
    }
    cur += char;
  }
  if (quote || escaped) return null;
  if (cur) out.push(cur);
  return out;
}

function stageValue(value: string | undefined): WorkflowStage | null {
  return value === "dev" || value === "test" || value === "release" ? value : null;
}

function entryDisposition(entry: RulesEntry): string {
  if (entry.projectionStatus === "INVALID") return "invalid";
  if (entry.projectionStatus === "INACTIVE") return "inactive";
  return entry.projectionStatus.toLowerCase();
}

function jsonReport(resolution: RulesResolution, counts: {
  available: number;
  active: number;
  included: number;
  partial: number;
  omitted: number;
  invalid: number;
  inactive: number;
}): string {
  return JSON.stringify({
    schemaVersion: 1,
    generation: resolution.generation,
    stage: resolution.stage,
    targets: resolution.targets,
    status: resolution.blocksCertification ? "blocked" : "ok",
    counts,
    known_complete: resolution.knownComplete,
    totals: {
      bytes: resolution.bytes,
      tokens: resolution.tokens,
      max_bytes: resolution.limits.maxBytes,
      max_tokens: resolution.limits.maxTokens,
    },
    warnings: resolution.warnings,
    checks: resolution.obligations.map((item) => ({ id: item.checkId, source_id: item.sourceId, approval: "not_evaluated" })),
    entries: resolution.entries.map((entry) => ({
      id: entry.id,
      tier: entry.tier,
      source: entry.relPath,
      scope_roots: entry.scopeRoot === "~" ? ["~"] : [entry.scopeRoot],
      reasons: entry.reasons,
      stage: entry.stage,
      matched_paths: entry.matchedPaths,
      trust: entry.trust,
      projection_status: entry.projectionStatus,
      estimated_tokens: entry.estimatedTokens,
      check_ids: entry.checks,
      disposition: entryDisposition(entry),
    })),
  });
}

function countsOf(resolution: RulesResolution) {
  const entries = resolution.entries;
  return {
    available: entries.length,
    active: resolution.selection.active.length,
    included: entries.filter((entry) => entry.projectionStatus === "INCLUDED").length,
    partial: entries.filter((entry) => entry.projectionStatus === "PARTIAL").length,
    omitted: entries.filter((entry) => entry.projectionStatus === "OMITTED").length,
    invalid: entries.filter((entry) => entry.projectionStatus === "INVALID").length,
    inactive: entries.filter((entry) => entry.projectionStatus === "INACTIVE").length,
  };
}

function summaryText(resolution: RulesResolution, includeAll: boolean): string {
  const counts = countsOf(resolution);
  const lines = [
    `Rules ${counts.active} active / ${counts.available} available · ${resolution.tokens} est. tokens · ${resolution.warnings.length} warning${resolution.warnings.length === 1 ? "" : "s"}`,
  ];
  const rows = resolution.entries.filter((entry) => includeAll || entry.projectionStatus === "INCLUDED" || entry.projectionStatus === "PARTIAL" || entry.projectionStatus === "INVALID");
  if (rows.length) {
    lines.push("");
    const width = Math.min(24, Math.max(6, ...rows.map((entry) => entry.tier.length)));
    for (const entry of rows) {
      const reason = entry.projectionStatus === "INACTIVE" ? `inactive (${entry.reasons.join(", ") || "not applicable"})`
        : entry.projectionStatus === "INVALID" ? `invalid (${entry.diagnostics.join(", ") || "header"})`
          : `${entry.stage}${entry.paths.length ? " + path" : ""}${entry.projectionStatus === "PARTIAL" ? " · partial" : entry.projectionStatus === "OMITTED" ? " · omitted" : ""}`;
      lines.push(`${entry.tier.padEnd(width)} ${entry.relPath}  ${reason}  ${entry.estimatedTokens}`);
    }
  } else {
    lines.push("");
    lines.push("No active rules.");
  }
  if (resolution.obligations.length) {
    lines.push("");
    lines.push(`Checks ${resolution.obligations.length} required · approval not evaluated`);
    for (const item of resolution.obligations) lines.push(`  ${item.checkId}  ${redactSecrets(item.command)}`);
  }
  if (resolution.warnings.length) {
    lines.push("");
    for (const warning of resolution.warnings.slice(0, 20)) lines.push(`! ${warning}`);
    if (resolution.warnings.length > 20) lines.push(`! ... ${resolution.warnings.length - 20} more warning(s)`);
  }
  return lines.join("\n");
}

function showText(entry: RulesEntry): string {
  const lines = [
    `Rule ${entry.id}`,
    `Tier: ${entry.tier}`,
    `Source: ${entry.relPath}`,
    `Scope: ${entry.scopeRoot === "~" ? "~" : entry.scopeRoot}`,
    `Trust: ${entry.trust}`,
    `Stage: ${entry.stage}`,
    `Paths: ${entry.paths.length ? entry.paths.join(", ") : "all"}`,
    `Status: ${entry.projectionStatus} (${entryDisposition(entry)})`,
    `Footprint: ${entry.projectedBytes} projected bytes · ~${entry.estimatedTokens} tokens · ${entry.bytes} source bytes`,
    `Digest: ${entry.digest.slice(0, 16)}`,
    `Imports: ${entry.imports.length ? entry.imports.join(", ") : "none"}`,
    `Refused imports: ${entry.refusedImports.length ? entry.refusedImports.map((item) => `${item.ref}:${item.code}`).join(", ") : "none"}`,
    `Checks: ${entry.checks.length} required${entry.checks.length ? ` (${entry.checks.join(", ")})` : ""} · approval not evaluated`,
  ];
  if (entry.diagnostics.length) lines.push(`Diagnostics: ${entry.diagnostics.join(", ")}`);
  return lines.join("\n");
}

function resolveFor(options: RulesCommandOptions, targets: readonly string[], stage: WorkflowStage): RulesResolution {
  return resolveRules({
    workspace: options.workspace,
    homeDir: options.homeDir,
    targets,
    stage,
    trusted: options.trusted !== false,
    ...(options.config ? { config: options.config } : {}),
    ...(options.fs ? { fs: options.fs } : {}),
    ...(options.isIgnoredLocal ? { isIgnoredLocal: options.isIgnoredLocal } : {}),
    ...(options.allowLocalOutsideGit ? { allowLocalOutsideGit: true } : {}),
  });
}

export function executeRulesCommand(args: string, options: RulesCommandOptions): RulesCommandResult {
  const tokens = tokenize(args.trim());
  if (tokens === null) return { success: false, output: "Usage: /rules [list [--json] | show <id> | explain <path> [--stage dev|test|release] [--json]]" };
  const command = tokens[0]?.toLowerCase();
  const json = tokens.includes("--json");
  try {
    if (!command || command === "list" || command === "summary") {
      if (command !== undefined && tokens.slice(1).some((token) => token !== "--json")) {
        return { success: false, output: "Usage: /rules [list [--json] | show <id> | explain <path> [--stage dev|test|release] [--json]]" };
      }
      const resolution = resolveFor(options, [], "dev");
      const counts = countsOf(resolution);
      return { success: true, output: json ? jsonReport(resolution, counts) : summaryText(resolution, command === "list") };
    }
    if (command === "show") {
      const id = tokens[1];
      if (!id || tokens.length > 2) return { success: false, output: "Usage: /rules show <id>" };
      const resolution = resolveFor(options, [], "dev");
      const entry = resolution.entries.find((item) => item.id === id);
      if (!entry) return { success: false, output: `Unknown rule: ${redactSecrets(id)}. Run /rules list.` };
      return { success: true, output: showText(entry) };
    }
    if (command === "explain") {
      let target: string | undefined;
      let stage: WorkflowStage = "dev";
      for (let i = 1; i < tokens.length; i++) {
        const token = tokens[i]!;
        if (token === "--json") continue;
        if (token === "--stage") {
          const value = tokens[++i];
          const parsed = stageValue(value);
          if (!parsed) return { success: false, output: "Usage: /rules explain <path> [--stage dev|test|release]" };
          stage = parsed;
          continue;
        }
        if (token.startsWith("--stage=")) {
          const parsed = stageValue(token.slice("--stage=".length));
          if (!parsed) return { success: false, output: "Usage: /rules explain <path> [--stage dev|test|release]" };
          stage = parsed;
          continue;
        }
        if (token.startsWith("--")) return { success: false, output: `Unknown option: ${token}` };
        if (target !== undefined) return { success: false, output: "Usage: /rules explain <path> [--stage dev|test|release]" };
        target = token;
      }
      if (!target) return { success: false, output: "Usage: /rules explain <path> [--stage dev|test|release]" };
      const resolution = resolveFor(options, [target], stage);
      if (resolution.selection.invalidTargets.length > 0) {
        return { success: false, output: `Invalid workspace-relative target: ${redactSecrets(target)}` };
      }
      if (json) return { success: true, output: jsonReport(resolution, countsOf(resolution)) };
      const matched = resolution.entries.filter((entry) => entry.matchedPaths.length > 0 || entry.reasons.includes("active"));
      const lines = [
        `Rules for ${resolution.stage}: ${redactSecrets(target)}`,
        `Active: ${resolution.selection.active.length} · Checks ${resolution.obligations.length} required · approval not evaluated`,
        ...(matched.length
          ? matched.map((entry) => `- ${entry.tier} ${entry.relPath} · ${entry.reasons.join(", ")}${entry.matchedPaths.length ? ` · matched ${entry.matchedPaths.join(", ")}` : ""}`)
          : ["- none"]),
        ...(resolution.warnings.length ? ["", ...resolution.warnings.slice(0, 12).map((warning) => `! ${warning}`)] : []),
      ];
      return { success: true, output: lines.join("\n") };
    }
    return { success: false, output: "Usage: /rules [list [--json] | show <id> | explain <path> [--stage dev|test|release] [--json]]" };
  } catch (error) {
    return { success: false, output: redactSecrets(error instanceof Error ? error.message : String(error)) };
  }
}

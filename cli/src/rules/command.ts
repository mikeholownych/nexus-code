/*
 * Read-only `/rules` inspection handler shared by the REPL and sidecar. It never writes, trusts, or executes checks.
 */
import type { RuleFs } from "./discovery.js";
import type { RulesConfig } from "./config.js";
import type { WorkflowStage } from "./scope.js";
import { resolveRules, type RulesEntry, type RulesResolution } from "./projection.js";
import { proposedChecks } from "./init.js";
import { redactSecrets } from "../ui.js";

/** Single-line, terminal-safe display text: secrets redacted and control/line-separator characters escaped. */
function safeText(value: string): string {
  return redactSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export interface RulesCommandOptions {
  readonly workspace: string;
  readonly homeDir: string;
  readonly trusted?: boolean;
  readonly config?: RulesConfig;
  readonly configError?: { readonly field: string; readonly source: string; readonly message: string };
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
    generation: safeText(resolution.generation),
    stage: resolution.stage,
    targets: resolution.targets.map(safeText),
    status: resolution.blocksCertification ? "blocked" : "ok",
    counts,
    known_complete: resolution.knownComplete,
    totals: {
      bytes: resolution.bytes,
      tokens: resolution.tokens,
      max_bytes: resolution.limits.maxBytes,
      max_tokens: resolution.limits.maxTokens,
    },
    warnings: resolution.warnings.map(safeText),
    checks: resolution.obligations.map((item) => ({ id: safeText(item.checkId), source_id: safeText(item.sourceId), approval: "not_evaluated" })),
    entries: resolution.entries.map((entry) => ({
      id: safeText(entry.id),
      tier: entry.tier,
      source: safeText(entry.relPath),
      scope_roots: entry.scopeRoot === "~" ? ["~"] : [safeText(entry.scopeRoot)],
      reasons: entry.reasons.map(safeText),
      stage: entry.stage,
      matched_paths: entry.matchedPaths.map(safeText),
      trust: entry.trust,
      projection_status: entry.projectionStatus,
      estimated_tokens: entry.estimatedTokens,
      check_ids: entry.checks.map(safeText),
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

/** Checks this project could require but does not; each can also be passed to a goal with --verify. */
function proposalText(resolution: RulesResolution, workspace: string): string {
  const required = new Set(resolution.entries.flatMap((entry) => entry.verify));
  const proposals = proposedChecks(workspace).filter((check) => !required.has(check.command));
  if (!proposals.length) return "";
  return ["", "", "Proposed checks · not required (see /init --preview, or pass one to /goal --verify)",
    ...proposals.map((check) => `  ${safeText(check.command)}  from ${safeText(check.sources.join(", "))}`)].join("\n");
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
      const reason = entry.projectionStatus === "INACTIVE" ? `inactive (${safeText(entry.reasons.join(", ")) || "not applicable"})`
        : entry.projectionStatus === "INVALID" ? `invalid (${safeText(entry.diagnostics.join(", ")) || "header"})`
          : `${entry.stage}${entry.paths.length ? " + path" : ""}${entry.projectionStatus === "PARTIAL" ? " · partial" : entry.projectionStatus === "OMITTED" ? " · omitted" : ""}`;
      lines.push(`${entry.tier.padEnd(width)} ${safeText(entry.relPath)}  ${reason}  ${entry.estimatedTokens}`);
    }
  } else {
    lines.push("");
    lines.push("No active rules.");
  }
  if (resolution.obligations.length) {
    lines.push("");
    lines.push(`Checks ${resolution.obligations.length} required · approval not evaluated`);
    for (const item of resolution.obligations) lines.push(`  ${safeText(item.checkId)}  ${safeText(item.command)}`);
  }
  if (resolution.warnings.length) {
    lines.push("");
    for (const warning of resolution.warnings.slice(0, 20)) lines.push(`! ${safeText(warning)}`);
    if (resolution.warnings.length > 20) lines.push(`! ... ${resolution.warnings.length - 20} more warning(s)`);
  }
  return lines.join("\n");
}

function showText(entry: RulesEntry): string {
  const lines = [
    `Rule ${safeText(entry.id)}`,
    `Tier: ${entry.tier}`,
    `Source: ${safeText(entry.relPath)}`,
    `Scope: ${entry.scopeRoot === "~" ? "~" : safeText(entry.scopeRoot)}`,
    `Trust: ${entry.trust}`,
    `Stage: ${entry.stage}`,
    `Paths: ${entry.paths.length ? safeText(entry.paths.join(", ")) : "all"}`,
    `Status: ${entry.projectionStatus} (${entryDisposition(entry)})`,
    `Footprint: ${entry.projectedBytes} projected bytes · ~${entry.estimatedTokens} tokens · ${entry.bytes} source bytes`,
    `Digest: ${safeText(entry.digest.slice(0, 16))}`,
    `Imports: ${entry.imports.length ? safeText(entry.imports.join(", ")) : "none"}`,
    `Refused imports: ${entry.refusedImports.length ? safeText(entry.refusedImports.map((item) => `${item.ref}:${item.code}`).join(", ")) : "none"}`,
    `Checks: ${entry.checks.length} required${entry.checks.length ? ` (${safeText(entry.checks.join(", "))})` : ""} · approval not evaluated`,
  ];
  if (entry.diagnostics.length) lines.push(`Diagnostics: ${safeText(entry.diagnostics.join(", "))}`);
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
  if (options.configError) {
    const { field, source, message } = options.configError;
    return {
      success: false,
      output: json
        ? JSON.stringify({ schemaVersion: 1, status: "blocked", error: { field: safeText(field), source: safeText(source), message: safeText(message) } })
        : safeText(`Rules configuration invalid in ${source} (${field}): ${message}. Execution is blocked until the configuration is fixed.`),
    };
  }
  try {
    if (!command || command === "list" || command === "summary") {
      if (command !== undefined && tokens.slice(1).some((token) => token !== "--json")) {
        return { success: false, output: "Usage: /rules [list [--json] | show <id> | explain <path> [--stage dev|test|release] [--json]]" };
      }
      const resolution = resolveFor(options, [], "dev");
      const counts = countsOf(resolution);
      return { success: true, output: json ? jsonReport(resolution, counts) : summaryText(resolution, command === "list") + (command === "list" && options.trusted ? proposalText(resolution, options.workspace) : "") };
    }
    if (command === "show") {
      const id = tokens[1];
      if (!id || tokens.length > 2) return { success: false, output: "Usage: /rules show <id>" };
      const resolution = resolveFor(options, [], "dev");
      const entry = resolution.entries.find((item) => item.id === id);
      if (!entry) return { success: false, output: `Unknown rule: ${safeText(id)}. Run /rules list.` };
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
        if (token.startsWith("--")) return { success: false, output: `Unknown option: ${safeText(token)}` };
        if (target !== undefined) return { success: false, output: "Usage: /rules explain <path> [--stage dev|test|release]" };
        target = token;
      }
      if (!target) return { success: false, output: "Usage: /rules explain <path> [--stage dev|test|release]" };
      const resolution = resolveFor(options, [target], stage);
      if (resolution.selection.invalidTargets.length > 0) {
        return { success: false, output: `Invalid workspace-relative target: ${safeText(target)}` };
      }
      if (json) return { success: true, output: jsonReport(resolution, countsOf(resolution)) };
      const matched = resolution.entries.filter((entry) => entry.matchedPaths.length > 0 || entry.reasons.includes("active"));
      const lines = [
        `Rules for ${resolution.stage}: ${safeText(target)}`,
        `Active: ${resolution.selection.active.length} · Checks ${resolution.obligations.length} required · approval not evaluated`,
        ...(matched.length
          ? matched.map((entry) => `- ${entry.tier} ${safeText(entry.relPath)} · ${safeText(entry.reasons.join(", "))}${entry.matchedPaths.length ? ` · matched ${safeText(entry.matchedPaths.join(", "))}` : ""}`)
          : ["- none"]),
        ...(resolution.obligations.length
          ? ["", `Checks ${resolution.obligations.length} required · approval not evaluated`, ...resolution.obligations.slice(0, 12).map((item) => `  ${safeText(item.checkId)}  ${safeText(item.command)}`)]
          : []),
        ...(resolution.warnings.length ? ["", ...resolution.warnings.slice(0, 12).map((warning) => `! ${safeText(warning)}`)] : []),
      ];
      return { success: true, output: lines.join("\n") };
    }
    return { success: false, output: "Usage: /rules [list [--json] | show <id> | explain <path> [--stage dev|test|release] [--json]]" };
  } catch (error) {
    return { success: false, output: safeText(error instanceof Error ? error.message : String(error)) };
  }
}

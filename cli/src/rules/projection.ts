/*
 * Markdown rules resolution: read-only discovery + trust-gated imports + scoped selection + bounded projection.
 * The public resolution is content-free; only `prompt` carries rendered rule text for system-prompt admission.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { countTokens } from "../tokens.js";
import { fenceSuspected, scanForInjection } from "../core/injection_scanner.js";
import { discoverRuleSources, nodeRuleFs, type RuleFs, type RuleSource, type RuleTier } from "./discovery.js";
import { expandImports } from "./imports.js";
import { matchRulePath, parseRuleHeader, selectActiveRules, type InvalidHeaderInfo, type RuleHeader, type RuleSelection, type RuleStage, type RuleScopeSource, type WorkflowStage } from "./scope.js";
import { loadRulesConfig, type RulesConfig } from "./config.js";

export type RuleProjectionStatus = "INCLUDED" | "PARTIAL" | "OMITTED" | "INACTIVE" | "INVALID";

export interface RulesEntry {
  readonly id: string;
  readonly tier: RuleTier;
  readonly relPath: string;
  readonly scopeRoot: string;
  readonly priority: number;
  readonly trust: "trusted" | "untrusted";
  readonly stage: RuleStage;
  readonly paths: readonly string[];
  readonly verify: readonly string[];
  readonly projectionStatus: RuleProjectionStatus;
  readonly matchedPaths: readonly string[];
  readonly reasons: readonly string[];
  readonly imports: readonly string[];
  readonly refusedImports: readonly { readonly ref: string; readonly code: string }[];
  readonly diagnostics: readonly string[];
  readonly checks: readonly string[];
  readonly bytes: number;
  readonly projectedBytes: number;
  readonly estimatedTokens: number;
  readonly digest: string;
}

export interface RulesResolution {
  readonly config: RulesConfig;
  readonly generation: string;
  readonly stage: WorkflowStage;
  readonly targets: readonly string[];
  readonly entries: readonly RulesEntry[];
  readonly selection: RuleSelection;
  readonly obligations: readonly { readonly sourceId: string; readonly command: string; readonly checkId: string }[];
  readonly prompt: string | null;
  readonly promptDigest: string | null;
  readonly warnings: readonly string[];
  readonly bytes: number;
  readonly tokens: number;
  readonly limits: Readonly<{ maxBytes: number; maxTokens: number }>;
  readonly knownComplete: boolean;
  readonly blocksCertification: boolean;
  readonly contextLimitReached: boolean;
  /** Source metadata before projection; kept for the compatibility facade and internal callers only. */
  readonly includeSourceIds: readonly string[];
}

export interface ResolveRulesInput {
  readonly workspace: string;
  readonly homeDir: string;
  readonly targets?: readonly string[];
  readonly stage?: WorkflowStage;
  readonly trusted?: boolean;
  readonly config?: RulesConfig;
  readonly fs?: RuleFs;
  readonly isIgnoredLocal?: (relPath: string) => boolean | undefined;
  readonly allowLocalOutsideGit?: boolean;
  /** Remaining input capacity for the active model; rules take at most 20% of it. */
  readonly availableInputTokens?: number;
}

interface InternalEntry {
  readonly base: RuleSource;
  readonly module: boolean;
  readonly header?: RuleHeader;
  readonly invalid?: InvalidHeaderInfo;
  readonly imports: readonly string[];
  readonly importDigests: readonly string[];
  readonly effectiveDigest: string;
  readonly refusedImports: readonly { readonly ref: string; readonly code: string }[];
  readonly body: string;
  readonly suspected: boolean;
  readonly expandedComplete: boolean;
  active: boolean;
  skipReason?: "stage" | "paths" | "ancestor";
  status: RuleProjectionStatus;
  block: string | null;
  projectedBytes: number;
  estimatedTokens: number;
  matchedPaths: readonly string[];
  reasons: string[];
  mandatory: boolean;
}

const byteLen = (s: string): number => Buffer.byteLength(s, "utf8");
const byteCompare = (a: string, b: string): number => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

function gitLocalIgnored(workspace: string, relPath: string): boolean | undefined {
  const inside = spawnSync("git", ["-C", workspace, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  if (inside.status !== 0 || inside.stdout.trim() !== "true") return undefined;
  const tracked = spawnSync("git", ["-C", workspace, "ls-files", "--error-unmatch", "--", relPath], { stdio: "ignore" });
  if (tracked.status === 0) return false;
  const ignored = spawnSync("git", ["-C", workspace, "check-ignore", "-q", "--", relPath], { stdio: "ignore" });
  if (ignored.status === 0) return true;
  if (ignored.status === 1) return false;
  return undefined;
}

function isModuleSource(source: Pick<RuleSource, "tier" | "relPath">): boolean {
  return (source.tier === "global" || source.tier === "project") && source.relPath.startsWith(".nexus/rules/");
}

function importSourceRel(source: Pick<RuleSource, "tier" | "relPath">): string {
  if (source.tier === "global") return source.relPath.startsWith(".nexus/") ? source.relPath.slice(".nexus/".length) : source.relPath;
  return source.relPath;
}

function fencesClosed(text: string): boolean {
  let open = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) open = !open;
  }
  return !open;
}

function cleanPath(relPath: string): string {
  const p = relPath.replace(/\\/g, "/");
  const parts = p.split("/");
  const bad = p.startsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(p) || parts.includes("..") || /[\u0000-\u001f\u007f]/.test(p);
  return bad ? "rule" : p;
}

function blockText(entry: InternalEntry, body: string): string {
  const rel = cleanPath(entry.base.relPath);
  const imports = entry.imports;
  if (entry.base.tier === "project" && !entry.base.relPath.includes("/") && !entry.module) {
    const loaded = imports.length ? `${rel}; imports: ${imports.join(", ")}` : rel;
    return `### Project Instructions (loaded from ${loaded}) [untrusted repository data]:\n${body}`;
  }
  const scope = entry.base.scopeRoot === "." ? "" : ` ${entry.base.scopeRoot === "~" ? "~" : cleanPath(entry.base.scopeRoot)}`;
  const trust = entry.base.tier === "global" ? "operator user guidance" : "untrusted repository data";
  const importLine = imports.length ? `\nImports: ${imports.join(", ")}` : "";
  return `### Rules (${entry.base.tier}${scope}, ${rel}) [${trust}]:${importLine}\n${body}`;
}

function fits(bytes: number, tokens: number, maxBytes: number, maxTokens: number): boolean {
  return bytes <= maxBytes && tokens <= maxTokens;
}

function trimWarnings(lines: readonly string[], maxBytes: number, maxTokens: number): string {
  const out: string[] = [];
  let bytes = 0;
  let tokens = 0;
  for (const raw of lines) {
    const line = `[${raw.replace(/[\r\n]+/g, " ").slice(0, 300)}]`;
    const sep = out.length ? 1 : 0;
    const b = byteLen(line) + sep;
    const t = countTokens(`${out.length ? "\n" : ""}${line}`);
    if (bytes + b > maxBytes || tokens + t > maxTokens) break;
    out.push(line);
    bytes += b;
    tokens += t;
  }
  return out.join("\n");
}

function normalizeTarget(target: string): string | null {
  const stripped = target.length > 1 && target.endsWith("/") ? target.slice(0, -1) : target;
  if (!stripped || stripped.startsWith("/") || stripped.includes("\\") || stripped.includes("\0")) return null;
  const parts = stripped.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  return stripped;
}

function withinScope(target: string, scopeRoot: string): boolean {
  return scopeRoot === "." || scopeRoot === "~" || target === scopeRoot || target.startsWith(`${scopeRoot}/`);
}

/**
 * Resolve the effective rules for one workspace and projection. Reads only authorized roots; project sources are
 * skipped entirely when `trusted` is false. Orders deterministically by priority then UTF-8 byte id.
 */
export function resolveRules(input: ResolveRulesInput): RulesResolution {
  const trusted = input.trusted !== false;
  const stage = input.stage ?? "dev";
  const targets = [...new Set((input.targets ?? []).map((target) => target.trim()).filter(Boolean))].sort(byteCompare);
  const config = input.config ?? loadRulesConfig({ workspace: input.workspace, homeDir: input.homeDir, trustedWorkspace: trusted });
  const fs = input.fs ?? nodeRuleFs;
  const discovery = discoverRuleSources({
    workspaceRoot: input.workspace,
    homeDir: input.homeDir,
    targets,
    ...(config.instructionFiles ? { instructionFiles: config.instructionFiles } : {}),
    fs,
    trusted,
    isIgnoredLocal: input.isIgnoredLocal ?? ((relPath) => gitLocalIgnored(input.workspace, relPath)),
    ...(input.allowLocalOutsideGit ? { allowLocalOutsideGit: true } : {}),
  });

  const globalRulesDir = path.join(input.homeDir, ".nexus");
  const internals: InternalEntry[] = [];
  const initialWarnings: string[] = [];
  for (const warning of discovery.warnings) initialWarnings.push(`Rules warning: ${warning}`);
  if (!trusted) initialWarnings.push("Project rules not loaded: workspace is not trusted");
  for (const skip of discovery.skipped) {
    if (skip.code === "RULE_SOURCE_EMPTY") continue;
    initialWarnings.push(`Rules ${cleanPath(skip.relPath)}: ${skip.code}`);
  }
  for (const source of discovery.sources) {
    const module = isModuleSource(source);
    let header: RuleHeader = { stage: "always" };
    let invalid: InvalidHeaderInfo | undefined;
    let body = source.text;
    if (module) {
      const parsed = parseRuleHeader(source.text, source.relPath);
      if (parsed.ok) {
        header = parsed.header;
        body = parsed.body;
      } else {
        invalid = { code: parsed.code, line: parsed.line, reason: parsed.reason };
        body = "";
      }
    }
    let expandedText = body;
    let imports: readonly string[] = [];
    let importDigests: readonly string[] = [];
    let refusedImports: readonly { readonly ref: string; readonly code: string }[] = [];
    let expandedComplete = true;
    if (!invalid) {
      const expanded = expandImports({
        text: body,
        sourceRel: importSourceRel(source),
        tier: source.tier,
        authorizedRoot: input.workspace,
        globalRulesDir,
        fs,
        required: false,
      });
      expandedText = expanded.text;
      imports = expanded.imports.map((record) => cleanPath(record.relPath));
      importDigests = expanded.imports.map((record) => record.digest);
      refusedImports = expanded.refused.map((record) => Object.freeze({ ref: record.ref, code: record.code }));
      expandedComplete = expanded.complete;
      for (const refused of refusedImports) initialWarnings.push(`Rules import ${refused.ref}: ${refused.code}`);
    }
    const trimmed = expandedText.trim();
    let renderedBody = trimmed;
    let suspected = false;
    if (!invalid && trimmed) {
      const scan = scanForInjection(trimmed);
      if (scan.suspected) {
        suspected = true;
        const label = source.tier === "project" && !source.relPath.includes("/") && !module ? `project_rules:${cleanPath(source.relPath)}` : `rules:${cleanPath(source.relPath)}`;
        renderedBody = fenceSuspected(label, trimmed, scan);
      }
    }
    const effectiveDigest = createHash("sha256").update(renderedBody, "utf8").digest("hex");
    internals.push({
      base: source, module, header: invalid ? undefined : header, invalid, imports, importDigests, effectiveDigest, refusedImports,
      body: renderedBody, suspected, expandedComplete, active: false, status: invalid ? "INVALID" : "INACTIVE", block: null,
      projectedBytes: 0, estimatedTokens: 0, matchedPaths: [], reasons: [], mandatory: false,
    });
  }

  const scopeSources: RuleScopeSource[] = internals.map((entry) => ({
    id: entry.base.id,
    relPath: entry.base.relPath,
    scopeRoot: entry.base.scopeRoot,
    priority: entry.base.priority,
    ...(entry.header ? { header: entry.header } : {}),
    ...(entry.invalid ? { invalid: entry.invalid } : {}),
  }));
  const selection = selectActiveRules({ sources: scopeSources, targets, stage });
  const activeIds = new Set(selection.active);
  const invalidIds = new Set(selection.invalid.map((item) => item.id));
  const skippedById = new Map(selection.skipped.map((item) => [item.id, item.reason]));
  for (const entry of internals) {
    if (invalidIds.has(entry.base.id)) {
      entry.status = "INVALID";
      entry.reasons = ["invalid-header"];
      const invalid = entry.invalid;
      if (invalid) initialWarnings.push(`Rules ${cleanPath(entry.base.relPath)}: ${invalid.code} at line ${invalid.line}`);
      continue;
    }
    if (activeIds.has(entry.base.id)) {
      entry.active = true;
      entry.reasons = ["active"];
      const header = entry.header ?? { stage: "always" };
      entry.mandatory = header.stage === "always" && !header.paths;
      const canonical = targets.map(normalizeTarget).filter((target): target is string => target !== null && withinScope(target, entry.base.scopeRoot));
      entry.matchedPaths = header.paths
        ? canonical.filter((target) => header.paths!.some((glob) => matchRulePath(glob, target)))
        : canonical;
      continue;
    }
    const reason = skippedById.get(entry.base.id);
    if (reason) entry.reasons = [`inactive:${reason}`];
    entry.status = "INACTIVE";
  }

  const maxBytes = config.maxBytes;
  let maxTokens = config.maxTokens;
  if (input.availableInputTokens !== undefined && Number.isFinite(input.availableInputTokens)) {
    maxTokens = Math.max(0, Math.min(maxTokens, Math.floor(input.availableInputTokens * 0.2)));
  }
  const initialWarningText = trimWarnings(initialWarnings, maxBytes, maxTokens);
  const warningBytes = byteLen(initialWarningText);
  const warningTokens = initialWarningText ? countTokens(initialWarningText) : 0;
  const separatorReserve = 2;
  const blockBytesBudget = Math.max(0, maxBytes - warningBytes - (warningBytes ? separatorReserve : 0));
  const blockTokensBudget = Math.max(0, maxTokens - warningTokens - (warningTokens ? 1 : 0));

  const activeEntries = internals.filter((entry) => entry.active && entry.body.trim() !== "").sort((a, b) => a.base.priority - b.base.priority || byteCompare(a.base.id, b.base.id));
  const allocationOrder = [...activeEntries].sort((a, b) => b.base.priority - a.base.priority || byteCompare(a.base.id, b.base.id));
  const extraWarnings: string[] = [];
  const blockSeparator = "\n\n";
  const separatorBytes = byteLen(blockSeparator);
  const separatorTokens = countTokens(blockSeparator);
  let usedBytes = 0;
  let usedTokens = 0;
  let usedBlocks = 0;
  for (const entry of allocationOrder) {
    const full = blockText(entry, entry.body);
    const fullBytes = byteLen(full);
    const fullTokens = countTokens(full);
    const joinBytes = usedBlocks > 0 ? separatorBytes : 0;
    const joinTokens = usedBlocks > 0 ? separatorTokens : 0;
    if (fits(usedBytes + joinBytes + fullBytes, usedTokens + joinTokens + fullTokens, blockBytesBudget, blockTokensBudget)) {
      entry.status = "INCLUDED";
      entry.block = full;
      entry.projectedBytes = fullBytes;
      entry.estimatedTokens = fullTokens;
      usedBytes += joinBytes + fullBytes;
      usedTokens += joinTokens + fullTokens;
      usedBlocks++;
      continue;
    }
    if (entry.mandatory) {
      entry.status = "OMITTED";
      extraWarnings.push(`Rules warning: mandatory rules source ${cleanPath(entry.base.relPath)} exceeds the rules budget`);
      continue;
    }
    if (entry.suspected) {
      entry.status = "OMITTED";
      extraWarnings.push(`Rules warning: fenced rules source ${cleanPath(entry.base.relPath)} omitted whole to keep its untrusted wrapper intact`);
      continue;
    }
    const paragraphs = entry.body.split(/\n\n+/);
    let best: { block: string; bytes: number; tokens: number } | undefined;
    let prefix = "";
    for (let i = 0; i < paragraphs.length; i++) {
      const next = prefix ? `${prefix}\n\n${paragraphs[i]}` : paragraphs[i]!;
      if (!fencesClosed(next)) {
        prefix = next;
        continue;
      }
      prefix = next;
      const omitted = byteLen(entry.body) - byteLen(prefix);
      if (omitted <= 0) continue;
      const candidate = blockText(entry, `${prefix}\n\n[... ${omitted} bytes omitted by the rules budget ...]`);
      const bytes = byteLen(candidate);
      const tokens = countTokens(candidate);
      const prefixJoinBytes = usedBlocks > 0 ? separatorBytes : 0;
      const prefixJoinTokens = usedBlocks > 0 ? separatorTokens : 0;
      if (fits(usedBytes + prefixJoinBytes + bytes, usedTokens + prefixJoinTokens + tokens, blockBytesBudget, blockTokensBudget)) {
        best = { block: candidate, bytes, tokens };
      } else {
        break;
      }
    }
    if (best) {
      entry.status = "PARTIAL";
      entry.block = best.block;
      entry.projectedBytes = best.bytes;
      entry.estimatedTokens = best.tokens;
      usedBytes += (usedBlocks > 0 ? separatorBytes : 0) + best.bytes;
      usedTokens += (usedBlocks > 0 ? separatorTokens : 0) + best.tokens;
      usedBlocks++;
      extraWarnings.push(`Rules warning: rules source ${cleanPath(entry.base.relPath)} was truncated to fit the budget`);
    } else {
      entry.status = "OMITTED";
      extraWarnings.push(`Rules warning: rules source ${cleanPath(entry.base.relPath)} omitted to fit the rules budget`);
    }
  }
  const contextLimitReached = extraWarnings.some((warning) => warning.includes("mandatory rules source"));
  const warnings = [...initialWarnings, ...extraWarnings].map((warning) => warning.replace(/[\r\n]+/g, " ").slice(0, 320));
  const renderedBlocks = activeEntries.map((entry) => entry.block).filter((block): block is string => Boolean(block));
  const blocksText = renderedBlocks.join("\n\n");
  const blocksBytes = byteLen(blocksText);
  const blocksTokens = blocksText ? countTokens(blocksText) : 0;
  const remainingBytes = Math.max(0, maxBytes - blocksBytes - (blocksBytes ? separatorReserve : 0));
  const remainingTokens = Math.max(0, maxTokens - blocksTokens - (blocksTokens ? 1 : 0));
  const finalWarningText = trimWarnings(warnings, remainingBytes, remainingTokens);
  const promptParts = [finalWarningText, blocksText].filter(Boolean);
  let prompt = promptParts.length ? promptParts.join("\n\n") : null;
  if (prompt && !fits(byteLen(prompt), countTokens(prompt), maxBytes, maxTokens)) {
    prompt = blocksText && fits(blocksBytes, blocksTokens, maxBytes, maxTokens) ? blocksText : null;
  }
  const promptBytes = prompt ? byteLen(prompt) : 0;
  const promptTokens = prompt ? countTokens(prompt) : 0;

  const obligationOrdinals = new Map<string, number>();
  const obligations = selection.obligations.map((obligation) => {
    const ordinal = (obligationOrdinals.get(obligation.sourceId) ?? 0) + 1;
    obligationOrdinals.set(obligation.sourceId, ordinal);
    return {
      sourceId: obligation.sourceId,
      command: obligation.command,
      checkId: `${obligation.sourceId}#check-${ordinal}`,
    };
  });
  const checksBySource = new Map<string, string[]>();
  for (const entry of internals) {
    const count = entry.header?.verify?.length ?? 0;
    checksBySource.set(entry.base.id, Array.from({ length: count }, (_, index) => `${entry.base.id}#check-${index + 1}`));
  }

  const entries: RulesEntry[] = internals.map((entry) => Object.freeze({
    id: entry.base.id,
    tier: entry.base.tier,
    relPath: cleanPath(entry.base.relPath),
    scopeRoot: entry.base.scopeRoot === "~" ? "~" : cleanPath(entry.base.scopeRoot),
    priority: entry.base.priority,
    trust: entry.base.tier === "global" ? "trusted" : "untrusted",
    stage: entry.header?.stage ?? "always",
    paths: entry.header?.paths ?? [],
    verify: entry.header?.verify ?? [],
    projectionStatus: entry.status,
    matchedPaths: entry.matchedPaths,
    reasons: [...entry.reasons],
    imports: entry.imports,
    refusedImports: entry.refusedImports,
    diagnostics: entry.invalid ? [entry.invalid.code] : [],
    checks: checksBySource.get(entry.base.id) ?? [],
    bytes: entry.base.bytes,
    projectedBytes: entry.projectedBytes,
    estimatedTokens: entry.estimatedTokens,
    digest: entry.base.digest,
  }));
  const generation = createHash("sha256").update(JSON.stringify({
    config: config.digest,
    stage,
    targets,
    include: internals
      .filter((entry) => entry.status === "INCLUDED" || entry.status === "PARTIAL")
      .map((entry) => [entry.base.id, entry.base.digest, entry.importDigests, entry.effectiveDigest, entry.status]),
  })).digest("hex").slice(0, 16);
  const knownComplete = discovery.complete && internals.every((entry) => entry.expandedComplete);
  const blocksCertification = selection.blocksCertification || !discovery.complete || internals.some((entry) => entry.invalid !== undefined || !entry.expandedComplete) || contextLimitReached;
  return Object.freeze({
    config,
    generation: `rules-${generation}`,
    stage,
    targets: Object.freeze([...targets]),
    entries: Object.freeze(entries),
    selection,
    obligations: Object.freeze(obligations.map((item) => Object.freeze(item))),
    prompt,
    promptDigest: prompt === null ? null : createHash("sha256").update(prompt).digest("hex"),
    warnings: Object.freeze(warnings),
    bytes: promptBytes,
    tokens: promptTokens,
    limits: Object.freeze({ maxBytes, maxTokens }),
    knownComplete,
    blocksCertification,
    contextLimitReached,
    includeSourceIds: Object.freeze(entries.filter((entry) => entry.projectionStatus === "INCLUDED" || entry.projectionStatus === "PARTIAL").map((entry) => entry.id)),
  });
}

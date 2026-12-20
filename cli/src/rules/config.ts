/*
 * Bounded, rules-only nexus.toml configuration for global and trusted project rule resolution.
 * Only the [rules] table is interpreted; unrelated tables are ignored. No interpolation or executable values.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { parse as parseToml } from "smol-toml";
import { LEGACY_INSTRUCTION_FILES, validInstructionFiles } from "./discovery.js";

export type RulesConfigOrigin = "default" | "operator" | "project" | "flag";

export interface RulesConfig {
  readonly instructionFiles?: readonly string[];
  readonly maxBytes: number;
  readonly maxTokens: number;
  readonly origins: Readonly<{
    instructionFiles: RulesConfigOrigin;
    maxBytes: RulesConfigOrigin;
    maxTokens: RulesConfigOrigin;
  }>;
  readonly digest: string;
}

export interface RulesConfigFlags {
  readonly maxBytes?: unknown;
  readonly maxTokens?: unknown;
}

export interface LoadRulesConfigInput {
  readonly workspace: string;
  readonly homeDir: string;
  readonly trustedWorkspace: boolean;
  readonly flags?: RulesConfigFlags;
}

export class RulesConfigError extends Error {
  constructor(readonly field: string, readonly source: string, message: string) {
    super(`Invalid rules configuration in ${source} (${field}): ${message}`);
    this.name = "RulesConfigError";
  }
}

export const RULES_CONFIG_DEFAULTS = Object.freeze({
  maxBytes: 32768,
  maxTokens: 4096,
  maxBytesLimit: 262144,
  maxTokensLimit: 32768,
  configBytes: 256 * 1024,
});

const OPERATOR_FILE = "operator nexus.toml";
const PROJECT_FILE = "project nexus.toml";

function positiveInt(value: unknown, field: string, source: string, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RulesConfigError(field, source, `expected an integer from 1 to ${maximum}`);
  }
  return value;
}

function flagInt(value: unknown, field: string, maximum: number): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "boolean") throw new RulesConfigError(`--rules-${field === "maxBytes" ? "max-bytes" : "max-tokens"}`, "command line", "expected a positive integer");
  const parsed = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  return positiveInt(parsed, `--rules-${field === "maxBytes" ? "max-bytes" : "max-tokens"}`, "command line", maximum);
}

/** Validate explicit operator flags before any configuration file is read. */
export function parseRulesFlags(flags?: RulesConfigFlags): { maxBytes?: number; maxTokens?: number } {
  const maxBytes = flagInt(flags?.maxBytes, "maxBytes", RULES_CONFIG_DEFAULTS.maxBytesLimit);
  const maxTokens = flagInt(flags?.maxTokens, "maxTokens", RULES_CONFIG_DEFAULTS.maxTokensLimit);
  return {
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

export interface BoundedFsOps {
  lstatSync: typeof fs.lstatSync;
  statSync: typeof fs.statSync;
  openSync: typeof fs.openSync;
  fstatSync: typeof fs.fstatSync;
  readSync: typeof fs.readSync;
  closeSync: typeof fs.closeSync;
  readonly constants: typeof fs.constants;
}

export function readBoundedToml(file: string, source: string, allowSymlink: boolean, ops: BoundedFsOps = fs): Record<string, unknown> | undefined {
  let link: fs.Stats;
  try {
    link = ops.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new RulesConfigError("file", source, "file is unreadable");
  }
  let stat = link;
  if (link.isSymbolicLink()) {
    if (!allowSymlink) throw new RulesConfigError("file", source, "symlinks are not allowed");
    try {
      stat = ops.statSync(file);
    } catch {
      throw new RulesConfigError("file", source, "symlink target does not exist");
    }
  }
  if (!stat.isFile()) throw new RulesConfigError("file", source, "expected a regular file");
  if (stat.size > RULES_CONFIG_DEFAULTS.configBytes) throw new RulesConfigError("file", source, "file exceeds the 256 KiB limit");
  const openFlags = ops.constants.O_RDONLY | ops.constants.O_NONBLOCK | (allowSymlink ? 0 : ops.constants.O_NOFOLLOW);
  let fd: number;
  try {
    fd = ops.openSync(file, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new RulesConfigError("file", source, "symlinks are not allowed");
    throw new RulesConfigError("file", source, "file is unreadable");
  }
  let text: string;
  try {
    try {
      const opened = ops.fstatSync(fd);
      if (!opened.isFile()) throw new RulesConfigError("file", source, "expected a regular file");
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new RulesConfigError("file", source, "file changed during read");
      if (opened.size > RULES_CONFIG_DEFAULTS.configBytes) throw new RulesConfigError("file", source, "file exceeds the 256 KiB limit");
      const buffer = Buffer.allocUnsafe(RULES_CONFIG_DEFAULTS.configBytes + 1);
      let total = 0;
      while (total < buffer.length) {
        const n = ops.readSync(fd, buffer, total, buffer.length - total, null);
        if (n === 0) break;
        total += n;
      }
      if (total > RULES_CONFIG_DEFAULTS.configBytes) throw new RulesConfigError("file", source, "file exceeds the 256 KiB limit");
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, total));
    } finally {
      ops.closeSync(fd);
    }
  } catch (error) {
    if (error instanceof RulesConfigError) throw error;
    throw new RulesConfigError("file", source, "file could not be read as UTF-8");
  }
  let parsed: unknown;
  try {
    parsed = parseToml(text);
  } catch (error) {
    const details = error as { line?: unknown; column?: unknown } | undefined;
    const line = typeof details?.line === "number" && Number.isFinite(details.line) ? details.line : undefined;
    const column = typeof details?.column === "number" && Number.isFinite(details.column) ? details.column : undefined;
    const location = line !== undefined ? ` at line ${line}${column !== undefined ? `, column ${column}` : ""}` : "";
    throw new RulesConfigError("toml", source, `malformed TOML${location}; file contents are not echoed`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new RulesConfigError("toml", source, "expected a table document");
  return parsed as Record<string, unknown>;
}

interface PartialRulesConfig {
  readonly instructionFiles?: readonly string[];
  readonly maxBytes?: number;
  readonly maxTokens?: number;
}

function parseRulesTable(doc: Record<string, unknown> | undefined, source: string): PartialRulesConfig {
  if (!doc) return {};
  const table = doc.rules;
  if (table === undefined) return {};
  if (!table || typeof table !== "object" || Array.isArray(table)) throw new RulesConfigError("rules", source, "expected a table");
  const record = table as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!["instruction_files", "max_bytes", "max_tokens"].includes(key)) {
      throw new RulesConfigError(`rules.${key}`, source, "unknown key; allowed keys are instruction_files, max_bytes and max_tokens");
    }
  }
  let instructionFiles: readonly string[] | undefined;
  if (record.instruction_files !== undefined) {
    const raw = record.instruction_files;
    if (!Array.isArray(raw) || !raw.every((item): item is string => typeof item === "string") || !validInstructionFiles(raw)) {
      throw new RulesConfigError("rules.instruction_files", source, "expected 1-8 unique literal basenames, with AGENTS.md first and no separators or traversal");
    }
    instructionFiles = Object.freeze([...raw]);
  }
  const maxBytes = record.max_bytes === undefined ? undefined : positiveInt(record.max_bytes, "rules.max_bytes", source, RULES_CONFIG_DEFAULTS.maxBytesLimit);
  const maxTokens = record.max_tokens === undefined ? undefined : positiveInt(record.max_tokens, "rules.max_tokens", source, RULES_CONFIG_DEFAULTS.maxTokensLimit);
  return {
    ...(instructionFiles ? { instructionFiles } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

/**
 * Resolve defaults -> operator -> trusted project -> explicit operator flags. A project can narrow an operator
 * instruction-file allowlist and tighten limits, never expand or raise them. Errors name the field and source only.
 */
export function loadRulesConfig(input: LoadRulesConfigInput): RulesConfig {
  const parsedFlags = parseRulesFlags(input.flags);
  const operatorPath = path.join(input.homeDir, ".config", "nexus", "nexus.toml");
  const operator = parseRulesTable(readBoundedToml(operatorPath, OPERATOR_FILE, true), OPERATOR_FILE);
  const project = input.trustedWorkspace
    ? parseRulesTable(readBoundedToml(path.join(input.workspace, "nexus.toml"), PROJECT_FILE, false), PROJECT_FILE)
    : {};
  if (project.instructionFiles && !operator.instructionFiles) {
    const legacy = new Set(LEGACY_INSTRUCTION_FILES);
    if (!project.instructionFiles.every((name) => legacy.has(name))) {
      throw new RulesConfigError("rules.instruction_files", PROJECT_FILE, "project instruction_files must use the legacy filenames unless the operator sets an allowlist");
    }
  }

  let instructionFiles: readonly string[] | undefined;
  let instructionOrigin: RulesConfigOrigin = "default";
  if (operator.instructionFiles) {
    instructionFiles = operator.instructionFiles;
    instructionOrigin = "operator";
  }
  if (project.instructionFiles) {
    if (operator.instructionFiles) {
      const allowed = new Set(operator.instructionFiles);
      if (!project.instructionFiles.every((name) => allowed.has(name))) {
        throw new RulesConfigError("rules.instruction_files", PROJECT_FILE, "project cannot expand the operator instruction_files allowlist");
      }
    }
    instructionFiles = project.instructionFiles;
    instructionOrigin = "project";
  }

  let maxBytes: number = RULES_CONFIG_DEFAULTS.maxBytes;
  let maxBytesOrigin: RulesConfigOrigin = "default";
  if (operator.maxBytes !== undefined) {
    maxBytes = operator.maxBytes;
    maxBytesOrigin = "operator";
  }
  if (project.maxBytes !== undefined) {
    if (project.maxBytes > maxBytes) {
      throw new RulesConfigError("rules.max_bytes", PROJECT_FILE, `project cannot raise the effective limit (${maxBytes} bytes)`);
    }
    maxBytes = project.maxBytes;
    maxBytesOrigin = "project";
  }
  const flagBytes = parsedFlags.maxBytes;
  if (flagBytes !== undefined) {
    maxBytes = flagBytes;
    maxBytesOrigin = "flag";
  }

  let maxTokens: number = RULES_CONFIG_DEFAULTS.maxTokens;
  let maxTokensOrigin: RulesConfigOrigin = "default";
  if (operator.maxTokens !== undefined) {
    maxTokens = operator.maxTokens;
    maxTokensOrigin = "operator";
  }
  if (project.maxTokens !== undefined) {
    if (project.maxTokens > maxTokens) {
      throw new RulesConfigError("rules.max_tokens", PROJECT_FILE, `project cannot raise the effective limit (${maxTokens} tokens)`);
    }
    maxTokens = project.maxTokens;
    maxTokensOrigin = "project";
  }
  const flagTokens = parsedFlags.maxTokens;
  if (flagTokens !== undefined) {
    maxTokens = flagTokens;
    maxTokensOrigin = "flag";
  }

  const effective = {
    ...(instructionFiles ? { instructionFiles: Object.freeze([...instructionFiles]) } : {}),
    maxBytes,
    maxTokens,
    origins: {
      instructionFiles: instructionOrigin,
      maxBytes: maxBytesOrigin,
      maxTokens: maxTokensOrigin,
    },
  } as const;
  const digest = createHash("sha256").update(JSON.stringify({
    instructionFiles: effective.instructionFiles ? [...effective.instructionFiles] : null,
    maxBytes: effective.maxBytes,
    maxTokens: effective.maxTokens,
  })).digest("hex");
  return Object.freeze({ ...effective, digest });
}

/** Validate a partially built config object (used by consumers that accept HarnessConfig). */
export function normalizeRulesConfig(value: unknown): RulesConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RulesConfigError("rules", "configuration", "expected an effective rules configuration object");
  const record = value as Record<string, unknown>;
  const instructionFiles = record.instructionFiles === undefined
    ? undefined
    : Array.isArray(record.instructionFiles) && record.instructionFiles.every((item): item is string => typeof item === "string") && validInstructionFiles(record.instructionFiles)
      ? Object.freeze([...record.instructionFiles])
      : (() => { throw new RulesConfigError("rules.instruction_files", "configuration", "instruction_files is invalid"); })();
  const maxBytes = positiveInt(record.maxBytes, "rules.max_bytes", "configuration", RULES_CONFIG_DEFAULTS.maxBytesLimit);
  const maxTokens = positiveInt(record.maxTokens, "rules.max_tokens", "configuration", RULES_CONFIG_DEFAULTS.maxTokensLimit);
  const originsRaw = record.origins;
  if (!originsRaw || typeof originsRaw !== "object" || Array.isArray(originsRaw)) throw new RulesConfigError("rules.origins", "configuration", "origins is invalid");
  const origins = originsRaw as Record<string, unknown>;
  const validOrigin = (v: unknown): v is RulesConfigOrigin => v === "default" || v === "operator" || v === "project" || v === "flag";
  if (!validOrigin(origins.instructionFiles) || !validOrigin(origins.maxBytes) || !validOrigin(origins.maxTokens)) {
    throw new RulesConfigError("rules.origins", "configuration", "origins is invalid");
  }
  const digest = typeof record.digest === "string" && /^[0-9a-f]{64}$/.test(record.digest)
    ? record.digest
    : createHash("sha256").update(JSON.stringify({ instructionFiles: instructionFiles ?? null, maxBytes, maxTokens })).digest("hex");
  return Object.freeze({
    ...(instructionFiles ? { instructionFiles } : {}),
    maxBytes,
    maxTokens,
    origins: { instructionFiles: origins.instructionFiles, maxBytes: origins.maxBytes, maxTokens: origins.maxTokens },
    digest,
  });
}

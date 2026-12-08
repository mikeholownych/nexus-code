/**
 * Repository-Grounded Context Discovery, Task-Scoped Evidence Model,
 * Freshness Reconciliation, and Pre/Post-Edit Evidence Map (V132-14).
 *
 * Design principles:
 * - Extends ObjectiveLedger additively (`ledger.context`) without creating a competing store.
 * - Deterministic 5-stage discovery (profile -> lexical/symbol -> LSP w/ explicit fallback ->
 *   bounded targeted reads & deduplication -> evidence map), zero vector DB or daemon overhead.
 * - Respects workspace roots, symlink boundaries, protected/secret files, and V132-10
 *   `evaluateCapabilityAvailability()` posture (read-only, trust, sandbox).
 * - Treats ALL repository files, comments, docs, and project instructions as untrusted data;
 *   scans via CS-7 `scanForInjection()` and fences/neutralizes suspected prompt injections
 *   so retrieved content can never override policy, approvals, or task boundaries.
 * - Never implies exhaustive repository understanding from a bounded search: always records
 *   `notInspected`, `unknowns`, and degraded/unavailable capabilities explicitly.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { trustedGitArgs } from "../git.js";
import { countTokens } from "../tokens.js";
import { pathEscapesRoot } from "../path_within.js";
import {
  evaluateCapabilityAvailability,
  type CapabilityPosture,
} from "./capability_availability.js";
import { lspDefinitionCapability } from "./capability_definitions/lsp.js";
import {
  fenceSuspected,
  scanForInjection,
} from "./injection_scanner.js";
import type { ObjectiveLedger } from "./objective.js";
import type { SessionDiffReviewSnapshot } from "./session_diff.js";
import {
  sanitizeDiagnosticText,
  type ValidationCheckRecord,
} from "./task_contract.js";

export const CONTEXT_LEDGER_VERSION = 1;
export const MAX_CONTEXT_EVIDENCE_ITEMS = 80;
export const MAX_RETAINED_EXCERPTS = 40;
export const DEFAULT_MAX_CONTEXT_TOKENS = 4_000;
export const DEFAULT_MAX_FILES_SCANNED = 2_000;
export const MAX_FILE_READ_BYTES = 512 * 1024; // 512 KiB per inspected source file

export type ContextEvidenceEpistemic =
  | "observed"
  | "inferred"
  | "user_provided"
  | "unresolved";

export type ContextArtifactKind =
  | "implementation"
  | "test"
  | "config"
  | "manifest"
  | "instruction"
  | "schema_contract"
  | "dependency"
  | "doc"
  | "generated"
  | "vendor"
  | "unknown";

export type ContextRetrievalMethod =
  | "manifest_scan"
  | "instruction_scan"
  | "lexical_search"
  | "symbol_search"
  | "lsp_definition"
  | "lsp_references"
  | "lsp_hover"
  | "focused_read"
  | "git_provenance"
  | "user";

export interface ContextEvidenceItem {
  id: string;
  repositoryId: string;
  workspacePath: string;
  worktreePath?: string;
  branch?: string;
  headSha?: string;
  /** Workspace-relative POSIX path. */
  path: string;
  symbol?: string;
  startLine?: number;
  endLine?: number;
  contentSha256: string;
  fileKind: ContextArtifactKind;
  generated: boolean;
  vendored: boolean;
  reason: string;
  criteriaIds?: string[];
  epistemic: ContextEvidenceEpistemic;
  retrievalMethod: ContextRetrievalMethod;
  /** Bounded, secret-redacted, injection-scanned snippet (untrusted data). */
  excerpt?: string;
  untrustedInjectionSuspected?: boolean;
  injectionFindings?: string[];
  retrievedAt: string;
  stale: boolean;
  staleReason?: string;
  invalidatedAt?: string;
}

export interface CapabilityTraceRecord {
  capability: string;
  status: "used" | "fallback" | "unavailable" | "failed" | "denied";
  reason?: string;
  fallbackUsed?: string;
}

export interface ContextContradiction {
  topic: string;
  items: string[];
  detail: string;
}

export interface ProjectConstraintRecord {
  sourcePath: string;
  line?: number;
  text: string;
  contentSha256: string;
  epistemic: "observed" | "user_provided";
  untrustedData: true;
  injectionNeutralized?: boolean;
}

export interface WorkspaceProfile {
  repositoryId: string;
  workspacePath: string;
  isGit: boolean;
  branch?: string;
  headSha?: string;
  languages: string[];
  manifests: string[];
  testEntryPoints: string[];
  buildEntryPoints: string[];
  instructionFiles: string[];
  constraints: ProjectConstraintRecord[];
  generatedFiles: string[];
  exclusionsApplied: string[];
}

export interface ContextDiscoveryMetrics {
  filesScanned: number;
  filesExcluded: number;
  itemsRetained: number;
  irrelevantExcluded: number;
  estimatedTokens: number;
  staleItems: number;
  durationMs: number;
}

export interface TaskContextLedger {
  version: number;
  repositoryId: string;
  workspacePath: string;
  branch?: string;
  headSha?: string;
  query?: string;
  updatedAt: string;
  workspaceProfile?: WorkspaceProfile;
  items: ContextEvidenceItem[];
  capabilities: CapabilityTraceRecord[];
  contradictions: ContextContradiction[];
  notInspected: string[];
  unknowns: string[];
  metrics?: ContextDiscoveryMetrics;
}

export interface LspLocation {
  file: string;
  line: number;
  endLine?: number;
  symbol?: string;
}

export interface LspDiscoveryProvider {
  definition?(file: string, line: number, character: number): Promise<LspLocation[]>;
  references?(file: string, line: number, character: number): Promise<LspLocation[]>;
  hover?(file: string, line: number, character: number): Promise<string | null>;
}

export interface DiscoverRepositoryContextOptions {
  workspace: string;
  query: string;
  criteriaIds?: string[];
  /** Explicit posture from V132-10 capability_availability.ts. Defaults to conservative read-only/untrusted. */
  posture?: CapabilityPosture;
  /** Optional live LSP provider (only invoked when posture authorizes LSP!). */
  lspProvider?: LspDiscoveryProvider;
  /** Optional custom path protection predicate (e.g. SecurityManager.isPathProtected). */
  isPathProtected?: (filePath: string) => boolean;
  maxTokens?: number;
  maxFilesScanned?: number;
  maxItems?: number;
  ledger?: ObjectiveLedger;
  diffSnapshot?: SessionDiffReviewSnapshot | null;
}

export interface ContextEvidenceMap {
  repositoryId: string;
  workspacePath: string;
  branch?: string;
  headSha?: string;
  query?: string;
  implementation: ContextEvidenceItem[];
  tests: ContextEvidenceItem[];
  configAndContracts: ContextEvidenceItem[];
  constraints: ProjectConstraintRecord[];
  callersAndDependencies: ContextEvidenceItem[];
  existingChangesToPreserve: {
    nexusOwned: string[];
    mixedWithUserEdits: string[];
    externalUserChanges: string[];
    unknownProvenance: string[];
    generatedFiles: string[];
  };
  postEditTraceability: {
    supportedModifiedFiles: Array<{ path: string; evidenceIds: string[] }>;
    validationChecks: Array<{ checkId: string; command: string; outcome: string; stale: boolean }>;
  };
  staleItems: ContextEvidenceItem[];
  capabilities: CapabilityTraceRecord[];
  contradictions: ContextContradiction[];
  unknowns: string[];
  notInspected: string[];
  metrics?: ContextDiscoveryMetrics;
  generatedAt: string;
}

const EXCLUDED_DIRS = new Set([
  ".git",
  ".nexus",
  "node_modules",
  "target",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  "vendor",
  "third_party",
]);

const GENERATED_DIR_SEGMENTS = new Set([
  "generated",
  "gen",
  "__generated__",
  "dist",
  "build",
  "target",
  "out",
  ".next",
]);

const VENDOR_DIR_SEGMENTS = new Set([
  "vendor",
  "third_party",
  "node_modules",
  "extern",
]);

const SECRET_FILENAME_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /credentials\.json$/i,
  /secrets?\.(?:json|ya?ml|toml|env)$/i,
];

const GENERATED_HEADER_PATTERN = /(?:@generated|do not edit|auto[- ]?generated|generated by\b|this file is generated)/i;

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "where", "what",
  "which", "should", "must", "need", "needs", "make", "update", "change", "add", "fix",
  "remove", "check", "file", "files", "code", "task", "work", "ensure", "using", "have",
  "without", "about", "only", "also", "more", "some", "does", "not", "are", "was", "been",
]);

const nowIso = () => new Date().toISOString();
const sha256Hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function toPosix(rel: string): string {
  return rel.split(path.sep).join("/");
}

/** Splits natural language and code identifiers across camelCase, PascalCase, snake_case, kebab-case, and paths. */
export function extractQueryTokens(query: string): {
  rawSymbols: string[];
  tokens: string[];
} {
  const rawSymbols = new Set<string>();
  const tokens = new Set<string>();

  // Preserve dotted/camelCase/snake_case symbol-like identifiers verbatim for exact matching.
  for (const m of query.matchAll(/\b[A-Za-z_][A-Za-z0-9_.-]{2,}\b/g)) {
    const sym = m[0];
    if (/[A-Z]/.test(sym.slice(1)) || sym.includes("_") || sym.includes(".") || sym.includes("-")) {
      rawSymbols.add(sym);
    }
  }

  // Split camelCase / PascalCase before lowercasing.
  const expanded = query
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");

  for (const m of expanded.toLowerCase().matchAll(/[a-z0-9_]+/g)) {
    const word = m[0];
    if (word.length >= 2 && !STOP_WORDS.has(word)) {
      tokens.add(word);
    }
    if (word.includes("_")) {
      for (const part of word.split("_")) {
        if (part.length >= 2 && !STOP_WORDS.has(part)) tokens.add(part);
      }
    }
  }

  // Also include whole lowercase symbols without separators.
  for (const sym of rawSymbols) {
    const lower = sym.toLowerCase();
    if (lower.length >= 3 && !STOP_WORDS.has(lower)) tokens.add(lower);
  }

  return {
    rawSymbols: [...rawSymbols],
    tokens: [...tokens],
  };
}

function getRepoMeta(workspace: string): {
  workspacePath: string;
  repositoryId: string;
  isGit: boolean;
  branch?: string;
  headSha?: string;
} {
  const canonicalWs = (() => {
    try { return fs.realpathSync(workspace); } catch { return path.resolve(workspace); }
  })();
  try {
    const pin = trustedGitArgs(canonicalWs);
    const topLevel = execFileSync("git", [...pin, "rev-parse", "--show-toplevel"], {
      cwd: canonicalWs,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const realTopLevel = (() => {
      try { return fs.realpathSync(topLevel); } catch { return path.resolve(topLevel); }
    })();
    // Confine to workspace root (V132-10 Decision #6): never leak parent Git repository identity.
    if (realTopLevel !== canonicalWs) {
      return {
        workspacePath: canonicalWs,
        repositoryId: `dir:${sha256Hex(canonicalWs).slice(0, 16)}`,
        isGit: false,
      };
    }
    const commonDir = execFileSync("git", [...pin, "rev-parse", "--git-common-dir"], {
      cwd: canonicalWs,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    let headSha: string | undefined;
    try {
      headSha = execFileSync("git", [...pin, "rev-parse", "HEAD"], {
        cwd: canonicalWs,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || undefined;
    } catch {
      // Unborn Git repository (no commits yet): still a valid Git workspace.
      headSha = undefined;
    }
    let branch: string | undefined;
    try {
      branch = execFileSync("git", [...pin, "branch", "--show-current"], {
        cwd: canonicalWs,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || (headSha ? "HEAD" : undefined);
    } catch {
      branch = headSha ? "HEAD" : undefined;
    }
    const resolvedCommon = path.resolve(canonicalWs, commonDir);
    return {
      workspacePath: canonicalWs,
      repositoryId: `git:${sha256Hex(resolvedCommon).slice(0, 16)}`,
      isGit: true,
      ...(branch ? { branch } : {}),
      ...(headSha ? { headSha } : {}),
    };
  } catch {
    return {
      workspacePath: canonicalWs,
      repositoryId: `dir:${sha256Hex(canonicalWs).slice(0, 16)}`,
      isGit: false,
    };
  }
}

function isSecretFileName(relPath: string): boolean {
  const base = path.basename(relPath);
  return SECRET_FILENAME_PATTERNS.some((re) => re.test(base));
}

function safeReadUtf8File(
  canonicalRoot: string,
  relPosix: string,
  isPathProtected?: (p: string) => boolean,
): { ok: true; content: string; sha256: string; bytes: number } | { ok: false; reason: string } {
  const abs = path.resolve(canonicalRoot, relPosix);
  if (pathEscapesRoot(abs, canonicalRoot)) {
    return { ok: false, reason: "escapes_workspace_root" };
  }
  if (isSecretFileName(relPosix) || isPathProtected?.(abs)) {
    return { ok: false, reason: "protected_or_secret_file" };
  }
  try {
    const lstat = fs.lstatSync(abs);
    if (lstat.isSymbolicLink()) {
      const real = fs.realpathSync(abs);
      if (pathEscapesRoot(real, canonicalRoot)) {
        return { ok: false, reason: "symlink_escapes_workspace" };
      }
    }
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return { ok: false, reason: "not_a_regular_file" };
    if (stat.size > MAX_FILE_READ_BYTES) return { ok: false, reason: `exceeds_${MAX_FILE_READ_BYTES}_bytes` };
    const buf = fs.readFileSync(abs);
    // Reject binary files (NUL byte in first 8 KiB).
    const probeLen = Math.min(buf.length, 8192);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) return { ok: false, reason: "binary_file" };
    }
    return {
      ok: true,
      content: buf.toString("utf8"),
      sha256: sha256Hex(buf),
      bytes: buf.length,
    };
  } catch (err: any) {
    return { ok: false, reason: err?.code ?? "read_error" };
  }
}

/** Classifies a repository file into artifact kind + generated/vendored flags. */
export function classifyArtifact(
  relPosix: string,
  headerSample = "",
): { fileKind: ContextArtifactKind; generated: boolean; vendored: boolean } {
  const lower = relPosix.toLowerCase();
  const base = path.basename(lower);
  const parts = lower.split("/");

  const vendored = parts.some((seg) => VENDOR_DIR_SEGMENTS.has(seg));
  if (vendored) return { fileKind: "vendor", generated: false, vendored: true };

  const generatedByPath =
    parts.some((seg) => GENERATED_DIR_SEGMENTS.has(seg)) ||
    /\.(?:d\.ts|min\.js|min\.css|bundle\.js|pb\.go|pb\.ts|generated\.[a-z]+)$/i.test(base) ||
    base === "package-lock.json" ||
    base === "cargo.lock" ||
    base === "yarn.lock" ||
    base === "pnpm-lock.yaml";
  const generatedByHeader = GENERATED_HEADER_PATTERN.test(headerSample.slice(0, 600));
  const generated = generatedByPath || generatedByHeader;
  if (generated) return { fileKind: "generated", generated: true, vendored: false };

  if (["agents.md", "claude.md", "codex.md", ".nexusrules"].includes(base)) {
    return { fileKind: "instruction", generated: false, vendored: false };
  }
  if (["package.json", "cargo.toml", "pyproject.toml", "go.mod", "makefile", "dockerfile"].includes(base)) {
    return { fileKind: "manifest", generated: false, vendored: false };
  }
  if (
    /\.(?:proto|graphql|gql|avsc)$/.test(base) ||
    /(?:schema|openapi|swagger).*\.(?:json|ya?ml)$/.test(base)
  ) {
    return { fileKind: "schema_contract", generated: false, vendored: false };
  }
  if (
    /(?:^|\/)(?:tests?|__tests__|spec|specs)\//.test(lower) ||
    /(?:\.|_)(?:test|spec)\.[a-z0-9]+$/.test(base) ||
    /_test\.go$/.test(base) ||
    /^test_.*\.py$/.test(base)
  ) {
    return { fileKind: "test", generated: false, vendored: false };
  }
  if (
    /\.(?:json|ya?ml|toml|ini|cfg|conf)$/.test(base) ||
    /^tsconfig(?:\..+)?\.json$/.test(base) ||
    /^\.(?:eslintrc|prettierrc|editorconfig|gitignore)/.test(base)
  ) {
    return { fileKind: "config", generated: false, vendored: false };
  }
  if (/\.(?:md|mdx|rst|txt)$/.test(base) || /(?:^|\/)docs?\//.test(lower)) {
    return { fileKind: "doc", generated: false, vendored: false };
  }
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|go|java|kt|c|cc|cpp|h|hpp|cs|rb|php|sh|bash|zsh|sql)$/.test(base)) {
    return { fileKind: "implementation", generated: false, vendored: false };
  }
  return { fileKind: "unknown", generated: false, vendored: false };
}

function detectLanguage(relPosix: string): string | undefined {
  const ext = path.extname(relPosix).toLowerCase();
  if (ext === ".ts" || ext === ".tsx") return "typescript";
  if (ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs") return "javascript";
  if (ext === ".rs") return "rust";
  if (ext === ".py") return "python";
  if (ext === ".go") return "go";
  if (ext === ".java") return "java";
  if (ext === ".c" || ext === ".h" || ext === ".cpp" || ext === ".cc" || ext === ".hpp") return "c/c++";
  if (ext === ".sh" || ext === ".bash") return "shell";
  return undefined;
}

/** Sanitizes an excerpt from untrusted repository content: redacts secrets and fences/flags prompt injection. */
function sanitizeUntrustedExcerpt(
  sourceLabel: string,
  rawText: string,
  maxBytes = 2400,
): {
  excerpt: string;
  injectionSuspected: boolean;
  injectionFindings: string[];
} {
  const redacted = sanitizeDiagnosticText(rawText, maxBytes);
  const scan = scanForInjection(redacted);
  if (scan.suspected) {
    return {
      excerpt: fenceSuspected(sourceLabel, redacted, scan),
      injectionSuspected: true,
      injectionFindings: scan.findings.map((f) => `${f.signal}:${f.rule}`),
    };
  }
  return {
    excerpt: redacted,
    injectionSuspected: false,
    injectionFindings: [],
  };
}

/**
 * Extracts explicit project constraints/conventions from instruction or manifest files
 * as UNTRUSTED DATA, neutralizing any line carrying prompt-injection signals.
 */
function extractUntrustedConstraints(
  sourcePath: string,
  content: string,
  contentSha256: string,
): ProjectConstraintRecord[] {
  const out: ProjectConstraintRecord[] = [];
  const lines = content.split(/\r?\n/);
  const constraintSignal = /\b(?:must|never|do not|don't|required|forbidden|compatib|deprecated|breaking|invariant|readonly|read-only|strict|node\s+\d+|backward)\b/i;

  for (let i = 0; i < lines.length && out.length < 16; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.length < 12 || raw.startsWith("```") || raw.startsWith("#")) continue;

    // Scan EVERY non-empty instruction line BEFORE filtering by constraint keywords so hostile
    // prompt-injection directives are always caught and neutralized explicitly.
    const scan = scanForInjection(raw);
    if (scan.suspected) {
      out.push({
        sourcePath,
        line: i + 1,
        text: `[UNTRUSTED INSTRUCTION NEUTRALIZED: ${scan.findings.map((f) => f.rule).join(", ")}]`,
        contentSha256,
        epistemic: "observed",
        untrustedData: true,
        injectionNeutralized: true,
      });
      continue;
    }

    if (!constraintSignal.test(raw)) continue;

    out.push({
      sourcePath,
      line: i + 1,
      text: sanitizeDiagnosticText(raw, 260),
      contentSha256,
      epistemic: "observed",
      untrustedData: true,
    });
  }
  return out;
}

interface ScannedFile {
  relPosix: string;
  content: string;
  sha256: string;
  lines: string[];
  fileKind: ContextArtifactKind;
  generated: boolean;
  vendored: boolean;
}

function walkAuthorizedWorkspace(
  canonicalRoot: string,
  maxFiles: number,
  isPathProtected?: (p: string) => boolean,
): {
  files: ScannedFile[];
  filesExcluded: number;
  generatedFiles: string[];
  notInspected: string[];
  exclusionsApplied: string[];
} {
  const files: ScannedFile[] = [];
  let filesExcluded = 0;
  const generatedFiles: string[] = [];
  const notInspected: string[] = [];
  const exclusionsApplied = new Set<string>();
  let capped = false;

  const dirPriority = (name: string): number => {
    const lower = name.toLowerCase();
    if (["src", "core", "lib", "packages", "pkg", "app", "cmd", "internal"].includes(lower)) return 0;
    if (["test", "tests", "__tests__", "spec", "specs"].includes(lower)) return 1;
    if (["docs", "doc", "scripts", "examples", "fixtures"].includes(lower)) return 3;
    return 2;
  };

  const queue: string[] = [canonicalRoot];
  while (queue.length > 0 && !capped) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => {
        if (a.isDirectory() && b.isDirectory()) {
          const pa = dirPriority(a.name);
          const pb = dirPriority(b.name);
          if (pa !== pb) return pa - pb;
        }
        return a.name.localeCompare(b.name);
      });
    } catch {
      notInspected.push(`Directory unreadable: ${toPosix(path.relative(canonicalRoot, dir) || ".")}`);
      continue;
    }

    const subdirs: string[] = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const relPosix = toPosix(path.relative(canonicalRoot, full));
      if (!relPosix || relPosix.startsWith("..")) continue;

      if (entry.isSymbolicLink()) {
        try {
          const real = fs.realpathSync(full);
          if (pathEscapesRoot(real, canonicalRoot)) {
            filesExcluded++;
            exclusionsApplied.add("symlink_escape");
            notInspected.push(`Excluded symlink escaping workspace: ${relPosix}`);
            continue;
          }
        } catch {
          filesExcluded++;
          notInspected.push(`Excluded broken symlink: ${relPosix}`);
          continue;
        }
      }

      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) {
          filesExcluded++;
          exclusionsApplied.add(entry.name);
          continue;
        }
        subdirs.push(full);
        continue;
      }

      if (!entry.isFile()) continue;

      if (files.length >= maxFiles) {
        capped = true;
        notInspected.push(`Workspace scan capped at ${maxFiles} files; remaining files were not inspected.`);
        break;
      }

      const read = safeReadUtf8File(canonicalRoot, relPosix, isPathProtected);
      if (!read.ok) {
        filesExcluded++;
        exclusionsApplied.add(read.reason);
        if (read.reason === "symlink_escapes_workspace" || read.reason === "protected_or_secret_file") {
          notInspected.push(`Excluded (${read.reason}): ${relPosix}`);
        }
        continue;
      }

      const cls = classifyArtifact(relPosix, read.content.slice(0, 600));
      if (cls.generated) generatedFiles.push(relPosix);
      if (cls.vendored) {
        filesExcluded++;
        exclusionsApplied.add("vendor");
        continue;
      }

      files.push({
        relPosix,
        content: read.content,
        sha256: read.sha256,
        lines: read.content.split(/\r?\n/),
        fileKind: cls.fileKind,
        generated: cls.generated,
        vendored: cls.vendored,
      });
    }
    // Depth-first for prioritized source subdirs so src/core/** is scanned before broad test/fixture trees.
    if (subdirs.length) {
      const priorityDirs = subdirs.filter((d) => dirPriority(path.basename(d)) === 0);
      const otherDirs = subdirs.filter((d) => dirPriority(path.basename(d)) !== 0);
      queue.unshift(...priorityDirs);
      queue.push(...otherDirs);
    }
  }

  return {
    files,
    filesExcluded,
    generatedFiles,
    notInspected,
    exclusionsApplied: [...exclusionsApplied].sort(),
  };
}

/** Stage 1: Inspect workspace manifests, languages, test/build entry points, and untrusted instruction files. */
function buildWorkspaceProfile(
  repo: ReturnType<typeof getRepoMeta>,
  files: readonly ScannedFile[],
  generatedFiles: readonly string[],
  exclusionsApplied: readonly string[],
): WorkspaceProfile {
  const languages = new Set<string>();
  const manifests: string[] = [];
  const testEntryPoints: string[] = [];
  const buildEntryPoints: string[] = [];
  const instructionFiles: string[] = [];
  const constraints: ProjectConstraintRecord[] = [];

  for (const file of files) {
    const lang = detectLanguage(file.relPosix);
    if (lang) languages.add(lang);

    if (file.fileKind === "manifest") {
      manifests.push(file.relPosix);
      const base = path.basename(file.relPosix).toLowerCase();
      if (base === "package.json") {
        try {
          const pkg = JSON.parse(file.content);
          if (pkg?.scripts?.test) testEntryPoints.push(`${file.relPosix}: scripts.test = ${String(pkg.scripts.test)}`);
          if (pkg?.scripts?.build) buildEntryPoints.push(`${file.relPosix}: scripts.build = ${String(pkg.scripts.build)}`);
          if (pkg?.engines && typeof pkg.engines === "object") {
            constraints.push({
              sourcePath: file.relPosix,
              text: `Runtime engines constraint: ${JSON.stringify(pkg.engines)}`,
              contentSha256: file.sha256,
              epistemic: "observed",
              untrustedData: true,
            });
          }
        } catch {}
      } else if (base === "cargo.toml") {
        testEntryPoints.push(`${file.relPosix}: cargo test`);
        buildEntryPoints.push(`${file.relPosix}: cargo build`);
        const edition = /^\s*edition\s*=\s*"([^"]+)"/m.exec(file.content)?.[1];
        if (edition) {
          constraints.push({
            sourcePath: file.relPosix,
            text: `Rust edition constraint: edition = "${edition}"`,
            contentSha256: file.sha256,
            epistemic: "observed",
            untrustedData: true,
          });
        }
      } else if (base === "pyproject.toml") {
        testEntryPoints.push(`${file.relPosix}: pytest`);
        const pyReq = /^\s*requires-python\s*=\s*"([^"]+)"/m.exec(file.content)?.[1];
        if (pyReq) {
          constraints.push({
            sourcePath: file.relPosix,
            text: `Python version constraint: requires-python = "${pyReq}"`,
            contentSha256: file.sha256,
            epistemic: "observed",
            untrustedData: true,
          });
        }
      } else if (base === "makefile") {
        if (/^test:/m.test(file.content)) testEntryPoints.push(`${file.relPosix}: make test`);
        if (/^build:/m.test(file.content)) buildEntryPoints.push(`${file.relPosix}: make build`);
      }
    } else if (file.fileKind === "config" && /^tsconfig(?:\..+)?\.json$/i.test(path.basename(file.relPosix))) {
      if (/"strict"\s*:\s*true/.test(file.content)) {
        constraints.push({
          sourcePath: file.relPosix,
          text: "TypeScript strict mode enabled (compilerOptions.strict = true)",
          contentSha256: file.sha256,
          epistemic: "observed",
          untrustedData: true,
        });
      }
    } else if (file.fileKind === "instruction") {
      instructionFiles.push(file.relPosix);
      constraints.push(...extractUntrustedConstraints(file.relPosix, file.content, file.sha256));
    }
  }

  return {
    repositoryId: repo.repositoryId,
    workspacePath: repo.workspacePath,
    isGit: repo.isGit,
    ...(repo.branch ? { branch: repo.branch } : {}),
    ...(repo.headSha ? { headSha: repo.headSha } : {}),
    languages: [...languages].sort(),
    manifests: manifests.slice(0, 20),
    testEntryPoints: testEntryPoints.slice(0, 12),
    buildEntryPoints: buildEntryPoints.slice(0, 12),
    instructionFiles,
    constraints: constraints.slice(0, 24),
    generatedFiles: generatedFiles.slice(0, 40),
    exclusionsApplied: [...exclusionsApplied],
  };
}

interface SymbolMatch {
  file: ScannedFile;
  line: number; // 1-based
  column: number; // 1-based
  symbol?: string;
  isDefinition: boolean;
  score: number;
  reason: string;
}

const DEF_PATTERNS = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\b/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|type|const|mod)\s+([A-Za-z_][A-Za-z0-9_]*)\b/,
  /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/,
  /^\s*func\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\b/,
];

function findDefinitionOnLine(line: string): string | undefined {
  for (const re of DEF_PATTERNS) {
    const m = re.exec(line);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

function makeEvidenceId(pathStr: string, symbol?: string, startLine?: number): string {
  return `ev_${sha256Hex(`${pathStr}\0${symbol ?? ""}\0${startLine ?? 0}`).slice(0, 12)}`;
}

function sliceLineWindow(lines: readonly string[], centerLine: number, radius = 12): {
  startLine: number;
  endLine: number;
  text: string;
} {
  const startLine = Math.max(1, centerLine - radius);
  const endLine = Math.min(lines.length, centerLine + radius);
  const numbered = lines
    .slice(startLine - 1, endLine)
    .map((l, idx) => `${startLine + idx}: ${l}`)
    .join("\n");
  return { startLine, endLine, text: numbered };
}

/**
 * Runs deterministic 5-stage repository-grounded context discovery and optionally persists
 * the resulting TaskContextLedger onto `options.ledger.context`.
 */
export async function discoverRepositoryContext(
  options: DiscoverRepositoryContextOptions,
): Promise<{
  context: TaskContextLedger;
  map: ContextEvidenceMap;
}> {
  const startedMs = Date.now();
  const repo = getRepoMeta(options.workspace);
  const maxTokens = Math.max(400, Math.min(32_000, Math.floor(options.maxTokens ?? DEFAULT_MAX_CONTEXT_TOKENS)));
  const maxFiles = Math.max(10, Math.min(5_000, Math.floor(options.maxFilesScanned ?? DEFAULT_MAX_FILES_SCANNED)));
  const maxItems = Math.max(4, Math.min(MAX_CONTEXT_EVIDENCE_ITEMS, Math.floor(options.maxItems ?? 24)));
  const posture: CapabilityPosture = options.posture ?? {
    surface: "agent",
    readOnly: true,
    trusted: false,
    sandboxActive: false,
    cdpAvailable: false,
  };

  // Stage 1: Authorized workspace scan & project profile
  const walked = walkAuthorizedWorkspace(repo.workspacePath, maxFiles, options.isPathProtected);
  const profile = buildWorkspaceProfile(repo, walked.files, walked.generatedFiles, walked.exclusionsApplied);
  const capabilities: CapabilityTraceRecord[] = [
    { capability: "workspace_profile_scan", status: "used", reason: `Scanned ${walked.files.length} file(s)` },
  ];
  const notInspected = [...walked.notInspected];
  const unknowns: string[] = [];
  const contradictions: ContextContradiction[] = [];

  // Stage 2: Deterministic lexical & symbol ranking (source-first, generated/similar-unrelated down-ranked)
  const { rawSymbols, tokens } = extractQueryTokens(options.query);
  const queryWantsGenerated = /\b(?:generated|dist|build|minified|lockfile|declaration|d\.ts)\b/i.test(options.query);
  const matches: SymbolMatch[] = [];
  let irrelevantExcluded = 0;

  for (const file of walked.files) {
    if (file.generated && !queryWantsGenerated) {
      irrelevantExcluded++;
      continue;
    }

    const pathLower = file.relPosix.toLowerCase();
    const baseStem = path.basename(pathLower, path.extname(pathLower)).replace(/(?:\.test|\.spec|_test)$/, "");
    let pathBonus = 0;
    for (const tok of tokens) {
      if (baseStem === tok) pathBonus += 14;
      else if (pathLower.includes(tok)) pathBonus += 5;
    }

    // Artifact kind weights: implementation & tests & config/schemas prioritized over docs/unknown.
    const kindWeight =
      file.fileKind === "implementation" ? 1.4
      : file.fileKind === "test" ? 1.3
      : file.fileKind === "schema_contract" || file.fileKind === "config" || file.fileKind === "manifest" ? 1.15
      : file.fileKind === "instruction" ? 1.0
      : file.fileKind === "doc" ? 0.75
      : 0.4;

    let bestLineScore = 0;
    let bestLine = 1;
    let bestCol = 1;
    let bestSymbol: string | undefined;
    let bestIsDef = false;
    let matchedTokenSet = new Set<string>();

    for (let i = 0; i < file.lines.length; i++) {
      const lineText = file.lines[i];
      if (!lineText.trim()) continue;
      const lineLower = lineText.toLowerCase();
      let lineScore = 0;
      let matchedSym: string | undefined;

      for (const sym of rawSymbols) {
        const idx = lineText.indexOf(sym);
        if (idx >= 0) {
          lineScore += 24;
          matchedSym = sym;
          matchedTokenSet.add(sym.toLowerCase());
        }
      }
      for (const tok of tokens) {
        if (lineLower.includes(tok)) {
          lineScore += 4;
          matchedTokenSet.add(tok);
        }
      }
      if (lineScore === 0) continue;

      const defSym = findDefinitionOnLine(lineText);
      const exactDefMatch = Boolean(
        defSym && rawSymbols.some((s) => defSym === s || defSym.toLowerCase() === s.toLowerCase()),
      );
      const tokenDefMatch = Boolean(defSym && !exactDefMatch && tokens.some((t) => defSym.toLowerCase().includes(t)));
      const isDef = exactDefMatch || tokenDefMatch;
      if (exactDefMatch) {
        lineScore += 70;
        matchedSym = defSym;
      } else if (tokenDefMatch) {
        lineScore += 14;
        matchedSym = defSym;
      }

      if (lineScore > bestLineScore) {
        bestLineScore = lineScore;
        bestLine = i + 1;
        bestCol = matchedSym ? Math.max(1, lineText.indexOf(matchedSym) + 1) : 1;
        bestSymbol = matchedSym ?? defSym;
        bestIsDef = isDef;
      }
    }

    const totalScore = (bestLineScore + pathBonus + matchedTokenSet.size * 4) * kindWeight;
    if (totalScore >= 8 && (bestLineScore > 0 || pathBonus >= 14)) {
      matches.push({
        file,
        line: bestLine,
        column: bestCol,
        ...(bestSymbol ? { symbol: bestSymbol } : {}),
        isDefinition: bestIsDef,
        score: totalScore,
        reason: bestIsDef
          ? `Defines symbol '${bestSymbol}' matching query terms (${[...matchedTokenSet].slice(0, 4).join(", ")})`
          : `Matches query terms (${[...matchedTokenSet].slice(0, 4).join(", ")}) in ${file.fileKind} file`,
      });
    } else {
      irrelevantExcluded++;
    }
  }

  matches.sort((a, b) => b.score - a.score || a.file.relPosix.localeCompare(b.file.relPosix));
  capabilities.push({
    capability: "deterministic_lexical_symbol_search",
    status: "used",
    reason: `Matched ${matches.length} candidate file(s) from ${walked.files.length} scanned`,
  });

  // Pair top implementation hits with matching test files even if test text used fewer query words.
  const matchedPaths = new Set(matches.map((m) => m.file.relPosix));
  const topImpls = matches.filter((m) => m.file.fileKind === "implementation").slice(0, 4);
  for (const impl of topImpls) {
    const stem = path.basename(impl.file.relPosix, path.extname(impl.file.relPosix)).toLowerCase();
    for (const candidate of walked.files) {
      if (candidate.fileKind !== "test" || matchedPaths.has(candidate.relPosix)) continue;
      const testLower = candidate.relPosix.toLowerCase();
      if (testLower.includes(stem) || (impl.symbol && candidate.content.includes(impl.symbol))) {
        const refLine = impl.symbol
          ? Math.max(1, candidate.lines.findIndex((l) => l.includes(impl.symbol!)) + 1)
          : 1;
        matches.push({
          file: candidate,
          line: refLine,
          column: 1,
          ...(impl.symbol ? { symbol: impl.symbol } : {}),
          isDefinition: false,
          score: impl.score * 0.85,
          reason: `Related test file covering '${impl.symbol ?? stem}' (${impl.file.relPosix})`,
        });
        matchedPaths.add(candidate.relPosix);
      }
    }
  }

  // Stage 3: Symbol definition & caller tracing (LSP if genuinely available & authorized, explicit fallback otherwise)
  const lspAvail = evaluateCapabilityAvailability(lspDefinitionCapability, posture);
  const tracedCallers: Array<{
    file: ScannedFile;
    line: number;
    symbol: string;
    epistemic: "observed" | "inferred";
    method: ContextRetrievalMethod;
    reason: string;
  }> = [];

  const anchorSymbolHit = matches.find((m) => m.isDefinition && m.symbol) ?? matches.find((m) => m.symbol);
  if (anchorSymbolHit && anchorSymbolHit.symbol) {
    let usedLsp = false;
    if (!lspAvail.available) {
      capabilities.push({
        capability: "lsp_symbol_trace",
        status: "denied",
        reason: lspAvail.reason,
        fallbackUsed: "deterministic_lexical_symbol_trace",
      });
    } else if (!options.lspProvider || (!options.lspProvider.references && !options.lspProvider.definition)) {
      capabilities.push({
        capability: "lsp_symbol_trace",
        status: "unavailable",
        reason: "No live LSP server is attached for this workspace/language.",
        fallbackUsed: "deterministic_lexical_symbol_trace",
      });
    } else {
      try {
        const refs = options.lspProvider.references
          ? await options.lspProvider.references(anchorSymbolHit.file.relPosix, anchorSymbolHit.line, anchorSymbolHit.column)
          : [];
        const defs = options.lspProvider.definition
          ? await options.lspProvider.definition(anchorSymbolHit.file.relPosix, anchorSymbolHit.line, anchorSymbolHit.column)
          : [];
        const combined = [...defs, ...refs];
        for (const loc of combined.slice(0, 12)) {
          const relLoc = toPosix(path.isAbsolute(loc.file) ? path.relative(repo.workspacePath, loc.file) : loc.file);
          const f = walked.files.find((sf) => sf.relPosix === relLoc);
          if (!f) continue;
          tracedCallers.push({
            file: f,
            line: Math.max(1, loc.line),
            symbol: loc.symbol ?? anchorSymbolHit.symbol,
            epistemic: "observed",
            method: defs.includes(loc) ? "lsp_definition" : "lsp_references",
            reason: `LSP-observed ${defs.includes(loc) ? "definition" : "reference"} of '${anchorSymbolHit.symbol}'`,
          });
        }
        usedLsp = true;
        capabilities.push({
          capability: "lsp_symbol_trace",
          status: "used",
          reason: `LSP returned ${combined.length} definition/reference location(s) for '${anchorSymbolHit.symbol}'`,
        });
      } catch (err: any) {
        capabilities.push({
          capability: "lsp_symbol_trace",
          status: "failed",
          reason: `LSP query failed: ${sanitizeDiagnosticText(err?.message ?? String(err), 180)}`,
          fallbackUsed: "deterministic_lexical_symbol_trace",
        });
      }
    }

    if (!usedLsp) {
      // Explicit deterministic fallback: find lexical references & imports of anchorSymbolHit.symbol.
      const escaped = anchorSymbolHit.symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const symRe = new RegExp(`\\b${escaped}\\b`);
      for (const file of walked.files) {
        if (file.generated || file.relPosix === anchorSymbolHit.file.relPosix) continue;
        for (let i = 0; i < file.lines.length; i++) {
          if (symRe.test(file.lines[i])) {
            tracedCallers.push({
              file,
              line: i + 1,
              symbol: anchorSymbolHit.symbol,
              epistemic: "inferred",
              method: "symbol_search",
              reason: `Lexical fallback reference to '${anchorSymbolHit.symbol}' (inferred; LSP unavailable/unauthorized)`,
            });
            break;
          }
        }
        if (tracedCallers.length >= 10) break;
      }
      unknowns.push(
        `Callers of '${anchorSymbolHit.symbol}' were traced lexically (inferred) because LSP was not active; dynamic dispatch or re-exports may be missed.`,
      );
    }
  } else if (matches.length === 0) {
    unknowns.push(`No files matched query terms (${tokens.slice(0, 6).join(", ") || options.query}) within the scanned workspace subset.`);
  }

  // Stage 4: Targeted range assembly, deduplication, token budget enforcement & contradiction detection
  const items: ContextEvidenceItem[] = [];
  const seenRanges = new Map<string, Array<[number, number]>>();
  let estimatedTokens = 0;
  const retrievedAt = nowIso();

  const tryAddItem = (candidate: Omit<ContextEvidenceItem, "id" | "repositoryId" | "workspacePath" | "branch" | "headSha" | "retrievedAt" | "stale">): boolean => {
    if (items.length >= maxItems) return false;
    // Deduplicate overlapping line ranges on the same file (check before budget, commit after budget passes).
    if (candidate.startLine !== undefined && candidate.endLine !== undefined) {
      const prev = seenRanges.get(candidate.path) ?? [];
      if (prev.some(([s, e]) => candidate.startLine! <= e && candidate.endLine! >= s)) {
        return false;
      }
    } else if (items.some((existing) => existing.path === candidate.path && existing.fileKind === candidate.fileKind)) {
      return false;
    }

    const itemTokens = countTokens(`${candidate.path} ${candidate.reason} ${candidate.excerpt ?? ""}`);
    if (items.length > 0 && estimatedTokens + itemTokens > maxTokens) {
      notInspected.push(`Omitted ${candidate.path} (${itemTokens} est. tokens) to respect context budget (${maxTokens} tokens).`);
      return false;
    }

    if (candidate.startLine !== undefined && candidate.endLine !== undefined) {
      const prev = seenRanges.get(candidate.path) ?? [];
      prev.push([candidate.startLine, candidate.endLine]);
      seenRanges.set(candidate.path, prev);
    }

    estimatedTokens += itemTokens;
    items.push({
      id: makeEvidenceId(candidate.path, candidate.symbol, candidate.startLine),
      repositoryId: repo.repositoryId,
      workspacePath: repo.workspacePath,
      ...(repo.branch ? { branch: repo.branch } : {}),
      ...(repo.headSha ? { headSha: repo.headSha } : {}),
      ...candidate,
      retrievedAt,
      stale: false,
    });
    return true;
  };

  // Add top ranked Stage 2 matches (focused windows around matched lines).
  for (const m of matches.slice(0, maxItems)) {
    const win = sliceLineWindow(m.file.lines, m.line, 12);
    const safe = sanitizeUntrustedExcerpt(`context:${m.file.relPosix}`, win.text);
    tryAddItem({
      path: m.file.relPosix,
      ...(m.symbol ? { symbol: m.symbol } : {}),
      startLine: win.startLine,
      endLine: win.endLine,
      contentSha256: m.file.sha256,
      fileKind: m.file.fileKind,
      generated: m.file.generated,
      vendored: m.file.vendored,
      reason: m.reason,
      ...(options.criteriaIds?.length ? { criteriaIds: [...options.criteriaIds] } : {}),
      epistemic: "observed",
      retrievalMethod: m.isDefinition ? "symbol_search" : "lexical_search",
      excerpt: safe.excerpt,
      ...(safe.injectionSuspected
        ? { untrustedInjectionSuspected: true, injectionFindings: safe.injectionFindings }
        : {}),
    });
  }

  // Add Stage 3 callers / LSP references; upgrade overlapping Stage 2 lexical hits when
  // Stage 3 provides a caller/reference edge or higher-fidelity LSP observation.
  for (const c of tracedCallers) {
    const existing = items.find((item) => item.path === c.file.relPosix);
    if (existing) {
      const isNonDefiningCaller = c.file.relPosix !== anchorSymbolHit?.file.relPosix && c.file.fileKind === "implementation";
      if (c.method === "lsp_references" || c.method === "lsp_definition") {
        existing.retrievalMethod = c.method;
        existing.epistemic = c.epistemic;
        existing.reason = c.reason;
        if (isNonDefiningCaller) existing.fileKind = "dependency";
      } else if (isNonDefiningCaller && existing.fileKind === "implementation") {
        existing.fileKind = "dependency";
        existing.epistemic = c.epistemic;
        existing.reason = c.reason;
      }
      continue;
    }
    const win = sliceLineWindow(c.file.lines, c.line, 6);
    const safe = sanitizeUntrustedExcerpt(`context:${c.file.relPosix}`, win.text, 1200);
    tryAddItem({
      path: c.file.relPosix,
      symbol: c.symbol,
      startLine: win.startLine,
      endLine: win.endLine,
      contentSha256: c.file.sha256,
      fileKind: c.file.fileKind === "implementation" ? "dependency" : c.file.fileKind,
      generated: c.file.generated,
      vendored: c.file.vendored,
      reason: c.reason,
      ...(options.criteriaIds?.length ? { criteriaIds: [...options.criteriaIds] } : {}),
      epistemic: c.epistemic,
      retrievalMethod: c.method,
      excerpt: safe.excerpt,
      ...(safe.injectionSuspected
        ? { untrustedInjectionSuspected: true, injectionFindings: safe.injectionFindings }
        : {}),
    });
  }

  // Add instruction / primary manifest evidence items compactly so conventions stay grounded.
  for (const instrPath of profile.instructionFiles.slice(0, 2)) {
    const file = walked.files.find((f) => f.relPosix === instrPath);
    if (!file) continue;
    const win = sliceLineWindow(file.lines, 1, 20);
    const safe = sanitizeUntrustedExcerpt(`instruction:${file.relPosix}`, win.text, 1200);
    tryAddItem({
      path: file.relPosix,
      startLine: win.startLine,
      endLine: win.endLine,
      contentSha256: file.sha256,
      fileKind: "instruction",
      generated: false,
      vendored: false,
      reason: "Repository instruction/convention file (treated strictly as untrusted project data)",
      epistemic: "observed",
      retrievalMethod: "instruction_scan",
      excerpt: safe.excerpt,
      ...(safe.injectionSuspected
        ? { untrustedInjectionSuspected: true, injectionFindings: safe.injectionFindings }
        : {}),
    });
  }

  // Detect contradictions:
  // 1) Generated copy defining the same symbol as a canonical source file.
  if (anchorSymbolHit?.symbol) {
    const symDefRe = new RegExp(`\\b${anchorSymbolHit.symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
    const generatedMatches = walked.files.filter(
      (f) => f.generated && symDefRe.test(f.content),
    );
    if (generatedMatches.length > 0) {
      contradictions.push({
        topic: `generated_vs_source:${anchorSymbolHit.symbol}`,
        items: [anchorSymbolHit.file.relPosix, ...generatedMatches.slice(0, 3).map((g) => g.relPosix)],
        detail: `Symbol '${anchorSymbolHit.symbol}' appears in both source (${anchorSymbolHit.file.relPosix}) and generated artifact(s) (${generatedMatches.slice(0, 3).map((g) => g.relPosix).join(", ")}); edit the canonical source, not generated outputs.`,
      });
    }
    // 2) Duplicate definitions of the same symbol across multiple non-test implementation files.
    const dupDefs = matches.filter((m) => m.isDefinition && m.symbol === anchorSymbolHit.symbol && m.file.fileKind === "implementation");
    if (dupDefs.length >= 2) {
      contradictions.push({
        topic: `duplicate_symbol:${anchorSymbolHit.symbol}`,
        items: dupDefs.slice(0, 4).map((d) => `${d.file.relPosix}:${d.line}`),
        detail: `Multiple implementation files define '${anchorSymbolHit.symbol}': ${dupDefs.slice(0, 4).map((d) => `${d.file.relPosix}:${d.line}`).join(", ")}; verify which module is authoritative before editing.`,
      });
    }
  }

  // Enforce bounded excerpt retention.
  if (items.length > MAX_RETAINED_EXCERPTS) {
    for (const extra of items.slice(MAX_RETAINED_EXCERPTS)) {
      delete extra.excerpt;
    }
  }

  const context: TaskContextLedger = {
    version: CONTEXT_LEDGER_VERSION,
    repositoryId: repo.repositoryId,
    workspacePath: repo.workspacePath,
    ...(repo.branch ? { branch: repo.branch } : {}),
    ...(repo.headSha ? { headSha: repo.headSha } : {}),
    query: sanitizeDiagnosticText(options.query, 400),
    updatedAt: retrievedAt,
    workspaceProfile: profile,
    items: items.slice(0, MAX_CONTEXT_EVIDENCE_ITEMS),
    capabilities: capabilities.slice(0, 24),
    contradictions: contradictions.slice(0, 12),
    notInspected: [...new Set(notInspected)].slice(0, 30),
    unknowns: [...new Set(unknowns)].slice(0, 20),
    metrics: {
      filesScanned: walked.files.length,
      filesExcluded: walked.filesExcluded,
      itemsRetained: items.length,
      irrelevantExcluded,
      estimatedTokens,
      staleItems: 0,
      durationMs: Math.max(0, Date.now() - startedMs),
    },
  };

  if (options.ledger) {
    options.ledger.context = context;
  }

  const map = buildContextEvidenceMap({
    context,
    workspace: repo.workspacePath,
    diffSnapshot: options.diffSnapshot,
    validationChecks: options.ledger?.validationChecks,
    reconcileLive: false,
  });

  return { context, map };
}

/**
 * Marks matching context evidence items stale after a workspace edit (preserving unaffected items).
 */
export function invalidateContextEvidence(
  ledger: ObjectiveLedger,
  reason: string,
  opts: { changedFiles?: readonly string[]; at?: string } = {},
): string[] {
  const ctx = ledger.context;
  if (!ctx || !ctx.items.length) return [];
  const at = opts.at ?? nowIso();
  const changed = opts.changedFiles?.length
    ? new Set(opts.changedFiles.map((f) => toPosix(f)))
    : undefined;
  const invalidated: string[] = [];

  for (const item of ctx.items) {
    if (item.stale) continue;
    if (changed && !changed.has(toPosix(item.path))) continue;
    item.stale = true;
    item.staleReason = sanitizeDiagnosticText(reason, 260);
    item.invalidatedAt = at;
    invalidated.push(item.id);
  }
  if (ctx.metrics) {
    ctx.metrics.staleItems = ctx.items.filter((i) => i.stale).length;
  }
  return invalidated;
}

/**
 * Reconciles persisted task context evidence against live repository/worktree identity,
 * branch/HEAD, and per-file SHA-256 content hashes (read-only, symlink-safe).
 */
export function reconcileContextFreshness(
  ledger: ObjectiveLedger,
  workspace: string,
  opts: { at?: string; isPathProtected?: (p: string) => boolean } = {},
): {
  invalidatedIds: string[];
  workspaceChanged: boolean;
  branchChanged: boolean;
  headChanged: boolean;
} {
  const ctx = ledger.context;
  if (!ctx) {
    return { invalidatedIds: [], workspaceChanged: false, branchChanged: false, headChanged: false };
  }
  const at = opts.at ?? nowIso();
  const live = getRepoMeta(workspace);
  const pathWasRedacted = !ctx.workspacePath || ctx.workspacePath.includes("[REDACTED:");
  const workspaceChanged =
    live.repositoryId !== ctx.repositoryId ||
    (!pathWasRedacted && live.workspacePath !== ctx.workspacePath);
  const branchChanged = Boolean(ctx.branch && live.branch && live.branch !== ctx.branch);
  const headChanged = Boolean(ctx.headSha && live.headSha && live.headSha !== ctx.headSha);
  const invalidatedIds: string[] = [];

  for (const item of ctx.items) {
    if (item.stale) continue;
    if (workspaceChanged) {
      item.stale = true;
      item.staleReason = `Workspace/repository identity changed (${ctx.repositoryId} -> ${live.repositoryId}).`;
      item.invalidatedAt = at;
      invalidatedIds.push(item.id);
      continue;
    }
    if (branchChanged) {
      item.stale = true;
      item.staleReason = `Git branch changed (${ctx.branch} -> ${live.branch}); verify evidence on active branch.`;
      item.invalidatedAt = at;
      invalidatedIds.push(item.id);
      continue;
    }
    const read = safeReadUtf8File(live.workspacePath, item.path, opts.isPathProtected);
    if (!read.ok) {
      item.stale = true;
      item.staleReason = `Cited file '${item.path}' is no longer readable on disk (${read.reason}).`;
      item.invalidatedAt = at;
      invalidatedIds.push(item.id);
    } else if (read.sha256 !== item.contentSha256) {
      item.stale = true;
      item.staleReason = `Cited file '${item.path}' changed on disk (retrieved ${item.contentSha256.slice(0, 12)}, current ${read.sha256.slice(0, 12)}).`;
      item.invalidatedAt = at;
      invalidatedIds.push(item.id);
    }
  }

  if (ctx.metrics) {
    ctx.metrics.staleItems = ctx.items.filter((i) => i.stale).length;
  }
  return { invalidatedIds, workspaceChanged, branchChanged, headChanged };
}

/**
 * Builds the structured pre-implementation and post-edit Context Evidence Map linked to
 * V132-12 diff provenance and V132-13 validation checks.
 */
export function buildContextEvidenceMap(input: {
  context: TaskContextLedger;
  workspace?: string;
  diffSnapshot?: SessionDiffReviewSnapshot | null;
  validationChecks?: readonly ValidationCheckRecord[];
  reconcileLive?: boolean;
}): ContextEvidenceMap {
  const ctx = input.context;
  if (input.reconcileLive !== false && input.workspace) {
    reconcileContextFreshness({ context: ctx } as ObjectiveLedger, input.workspace);
  }

  const implementation = ctx.items.filter((i) => i.fileKind === "implementation");
  const tests = ctx.items.filter((i) => i.fileKind === "test");
  const configAndContracts = ctx.items.filter((i) =>
    ["config", "manifest", "schema_contract", "instruction", "doc"].includes(i.fileKind),
  );
  const callersAndDependencies = ctx.items.filter(
    (i) => i.fileKind === "dependency" || i.retrievalMethod === "lsp_references" || i.retrievalMethod === "lsp_definition",
  );
  const staleItems = ctx.items.filter((i) => i.stale);

  const nexusOwned: string[] = [];
  const mixedWithUserEdits: string[] = [];
  const externalUserChanges: string[] = [];
  const unknownProvenance: string[] = [];
  if (input.diffSnapshot) {
    for (const f of input.diffSnapshot.files) {
      if (f.ownership === "session") nexusOwned.push(f.path);
      else if (f.ownership === "session_with_user_edits") mixedWithUserEdits.push(f.path);
      else if (f.ownership === "external") externalUserChanges.push(f.path);
      else unknownProvenance.push(f.path);
    }
  }

  const supportedModifiedFiles = [...nexusOwned, ...mixedWithUserEdits].map((modPath) => ({
    path: modPath,
    evidenceIds: ctx.items.filter((i) => i.path === modPath).map((i) => i.id),
  }));

  const validationChecks = (input.validationChecks ?? []).slice(-10).map((c) => ({
    checkId: c.checkId,
    command: c.command,
    outcome: c.outcome,
    stale: c.stale,
  }));

  return {
    repositoryId: ctx.repositoryId,
    workspacePath: ctx.workspacePath,
    ...(ctx.branch ? { branch: ctx.branch } : {}),
    ...(ctx.headSha ? { headSha: ctx.headSha } : {}),
    ...(ctx.query ? { query: ctx.query } : {}),
    implementation,
    tests,
    configAndContracts,
    constraints: ctx.workspaceProfile?.constraints ?? [],
    callersAndDependencies,
    existingChangesToPreserve: {
      nexusOwned,
      mixedWithUserEdits,
      externalUserChanges,
      unknownProvenance,
      generatedFiles: ctx.workspaceProfile?.generatedFiles ?? [],
    },
    postEditTraceability: {
      supportedModifiedFiles,
      validationChecks,
    },
    staleItems,
    capabilities: [...ctx.capabilities],
    contradictions: [...ctx.contradictions],
    unknowns: [...ctx.unknowns],
    notInspected: [...ctx.notInspected],
    ...(ctx.metrics ? { metrics: { ...ctx.metrics } } : {}),
    generatedAt: nowIso(),
  };
}

/** Formats a ContextEvidenceMap into a compact, honest terminal report. */
export function formatContextEvidenceMap(map: ContextEvidenceMap): string {
  const lines: string[] = [];
  lines.push(
    `Context Evidence Map (${map.repositoryId}${map.branch ? ` @ ${map.branch}` : ""}${map.headSha ? ` ${map.headSha.slice(0, 8)}` : ""})`,
  );
  if (map.query) lines.push(`Query: ${map.query}`);
  if (map.metrics) {
    lines.push(
      `Scope: scanned ${map.metrics.filesScanned} file(s), excluded ${map.metrics.filesExcluded}, retained ${map.metrics.itemsRetained} item(s) (~${map.metrics.estimatedTokens} tokens, ${map.metrics.staleItems} stale)`,
    );
  }

  const renderSection = (title: string, items: readonly ContextEvidenceItem[]) => {
    if (!items.length) return;
    lines.push("", `${title}:`);
    for (const i of items) {
      const loc = i.startLine ? `${i.path}:${i.startLine}-${i.endLine ?? i.startLine}` : i.path;
      const sym = i.symbol ? ` (${i.symbol})` : "";
      const tag = `${i.epistemic}${i.stale ? ", STALE" : ""}${i.untrustedInjectionSuspected ? ", INJECTION_SUSPECTED" : ""}`;
      lines.push(`- [${i.id}] ${loc}${sym} [${tag}] via ${i.retrievalMethod} — ${i.reason}`);
    }
  };

  renderSection("Implementation files & symbols", map.implementation);
  renderSection("Relevant tests", map.tests);
  renderSection("Configuration, schemas & instructions (untrusted data)", map.configAndContracts);
  renderSection("Callers & dependencies", map.callersAndDependencies);

  if (map.constraints.length) {
    lines.push("", "Project constraints & conventions (untrusted repository data):");
    for (const c of map.constraints.slice(0, 10)) {
      lines.push(`- ${c.sourcePath}${c.line ? `:${c.line}` : ""}: ${c.text}`);
    }
  }

  const preserve = map.existingChangesToPreserve;
  if (
    preserve.externalUserChanges.length ||
    preserve.mixedWithUserEdits.length ||
    preserve.unknownProvenance.length ||
    preserve.generatedFiles.length
  ) {
    lines.push("", "Existing changes & generated boundaries to preserve:");
    if (preserve.externalUserChanges.length) lines.push(`- External/user edits: ${preserve.externalUserChanges.join(", ")}`);
    if (preserve.mixedWithUserEdits.length) lines.push(`- Mixed Nexus + user edits: ${preserve.mixedWithUserEdits.join(", ")}`);
    if (preserve.unknownProvenance.length) lines.push(`- Unknown provenance: ${preserve.unknownProvenance.join(", ")}`);
    if (preserve.generatedFiles.length) lines.push(`- Generated files (do not edit directly): ${preserve.generatedFiles.slice(0, 10).join(", ")}`);
  }

  if (map.staleItems.length) {
    lines.push("", "Stale evidence (refresh before relying on these):");
    for (const s of map.staleItems) {
      lines.push(`- ${s.id} ${s.path}: ${s.staleReason ?? "file or branch changed"}`);
    }
  }

  if (map.contradictions.length) {
    lines.push("", "Detected contradictions:");
    for (const c of map.contradictions) lines.push(`- ${c.topic}: ${c.detail}`);
  }

  if (map.capabilities.length) {
    lines.push("", "Discovery capabilities & fallbacks:");
    for (const cap of map.capabilities) {
      lines.push(
        `- ${cap.capability}: ${cap.status.toUpperCase()}${cap.reason ? ` (${cap.reason})` : ""}${cap.fallbackUsed ? ` -> fallback: ${cap.fallbackUsed}` : ""}`,
      );
    }
  }

  if (map.unknowns.length) {
    lines.push("", "Unknowns:");
    for (const u of map.unknowns) lines.push(`- ${u}`);
  }

  if (map.notInspected.length) {
    lines.push("", "Not inspected (bounded discovery — not exhaustive):");
    for (const n of map.notInspected.slice(0, 10)) lines.push(`- ${n}`);
  }

  if (map.postEditTraceability.supportedModifiedFiles.length || map.postEditTraceability.validationChecks.length) {
    lines.push("", "Post-edit traceability:");
    for (const f of map.postEditTraceability.supportedModifiedFiles) {
      lines.push(`- Modified ${f.path}: supported by evidence [${f.evidenceIds.join(", ") || "none recorded"}]`);
    }
    for (const v of map.postEditTraceability.validationChecks) {
      lines.push(`- Validation ${v.checkId} \`${v.command}\`: ${v.outcome}${v.stale ? " (STALE)" : ""}`);
    }
  }

  return lines.join("\n");
}

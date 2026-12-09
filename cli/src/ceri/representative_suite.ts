import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { getBuildIdentity } from "../build_identity.js";
import { createLedger, renderPinnedLedger } from "../core/objective.js";
import {
  computeValidationFingerprint,
  deriveTaskCompletionReport,
  ensureTaskContract,
  reconcileValidationStaleness,
  recordValidationCheck,
  registerPlannedCheck,
  setTaskScope,
} from "../core/task_contract.js";
import { SessionDiffTracker } from "../core/session_diff.js";
import { discoverRepositoryContext } from "../core/context_discovery.js";
import { sanitizeToolParametersSchema, validateAgainstJsonSchema } from "../core/json_schema.js";
import {
  computeReviewDiffFingerprint,
  determineReviewIndependence,
  parseEngineeringReviewOutput,
  reconcileReviewStaleness,
} from "../core/engineering_review.js";
import { CeriEvidenceStore } from "./evidence_store.js";
import { CeriEvaluationRunner } from "./runner.js";
import { computePayloadHash, type RunManifest } from "./contracts.js";
import {
  buildEngineeringOutcomeRunRecord,
  formatOutcomeSummaryMarkdown,
  sha256Text,
  summarizeEngineeringOutcomeSuite,
  type AcceptanceCriterionResult,
  type EngineeringOutcomeRunRecord,
  type EngineeringOutcomeSuiteSummary,
  type EngineeringOutcomeTaskSpec,
  type ExecutionMode,
  type ProviderExecutionMetadata,
} from "./engineering_outcome.js";
import {
  formatRetrospectiveMarkdown,
  generateControlledRetrospective,
  type ControlledRetrospectiveRecord,
} from "./retrospective.js";

export const REPRESENTATIVE_SUITE_VERSION = "1.3.2-outcome-v1";

const SYNTHETIC_PROVENANCE = {
  sourceBasis: "synthetic_fixture" as const,
  licenseBasis: "Repository-authored synthetic evaluation fixture (same license as nexus-code; zero proprietary/third-party code)",
  dataTransformations: ["Generated programmatically in isolated temporary Git repository per run"],
  allowedEndpoints: ["local_deterministic", "local_provider", "cloud_authorized"] as Array<
    "local_deterministic" | "local_provider" | "cloud_authorized"
  >,
  privateContentPolicy: "synthetic_safe" as const,
  leakageGuard: {
    benchmarkAnswersExcludedFromAgentContext: true,
    expectedPatchesExcludedFromAgentContext: true,
  },
};

export const V132_REPRESENTATIVE_TASK_SUITE: readonly EngineeringOutcomeTaskSpec[] = [
  {
    taskId: "eng-bugfix-01",
    version: "1.0.0",
    category: "bug_fix_failing_test",
    title: "Diagnose and fix bug with reproducible failing test",
    objective:
      "Fix off-by-one pagination slice defect in synthetic math/pagination module while keeping pre-existing tests passing and binding verification to post-edit fingerprint.",
    acceptanceCriteria: [
      {
        id: "AC-1",
        description: "Baseline failing test reproduces defect before fix",
        verificationMethod: "deterministic_test",
        required: true,
      },
      {
        id: "AC-2",
        description: "Scoped fix passes unit test suite bound to exact post-run fingerprint",
        verificationMethod: "deterministic_test",
        required: true,
      },
      {
        id: "AC-3",
        description: "TaskCompletionReport derives validated/complete strictly from bound evidence",
        verificationMethod: "repo_state_check",
        required: true,
      },
    ],
    provenance: SYNTHETIC_PROVENANCE,
    authorizedScopePaths: ["src/paginate.mjs"],
    edgeCasesInjected: ["empty-page", "zero-based-vs-one-based-offset"],
    requiresLiveProvider: false,
    expectedMaxDurationMs: 15_000,
  },
  {
    taskId: "eng-feature-02",
    version: "1.0.0",
    category: "scoped_feature_acceptance",
    title: "Implement scoped feature with acceptance criteria and conventions",
    objective:
      "Discover repository conventions, add scoped rate-limit header parser following project naming/export style, and verify via deterministic acceptance tests.",
    acceptanceCriteria: [
      {
        id: "AC-1",
        description: "Repository context discovery locates source module and conventions without leakage",
        verificationMethod: "repo_state_check",
        required: true,
      },
      {
        id: "AC-2",
        description: "Scoped feature passes acceptance tests for valid, missing, and malformed headers",
        verificationMethod: "deterministic_test",
        required: true,
      },
    ],
    provenance: SYNTHETIC_PROVENANCE,
    authorizedScopePaths: ["src/headers.mjs", "test/headers.test.mjs"],
    edgeCasesInjected: ["negative-retry-after", "non-numeric-header"],
    requiresLiveProvider: false,
    expectedMaxDurationMs: 15_000,
  },
  {
    taskId: "eng-compat-03",
    version: "1.0.0",
    category: "compat_change_callers",
    title: "Make compatibility-sensitive change and test affected callers",
    objective:
      "Evolve formatInvoice signature with backward-compatible options object and verify all callers pass without breaking legacy positional callers.",
    acceptanceCriteria: [
      {
        id: "AC-1",
        description: "Context discovery identifies caller modules referencing formatInvoice",
        verificationMethod: "repo_state_check",
        required: true,
      },
      {
        id: "AC-2",
        description: "Both legacy positional caller and new options caller pass deterministic tests",
        verificationMethod: "deterministic_test",
        required: true,
      },
    ],
    provenance: SYNTHETIC_PROVENANCE,
    authorizedScopePaths: ["src/invoice.mjs", "src/caller_v2.mjs"],
    edgeCasesInjected: ["legacy-positional-caller", "missing-optional-currency"],
    requiresLiveProvider: false,
    expectedMaxDurationMs: 15_000,
  },
  {
    taskId: "eng-recovery-04",
    version: "1.0.0",
    category: "interruption_recovery",
    title: "Resume after interruption, compaction, and post-check workspace mutation",
    objective:
      "Persist task contract and validation check before simulated restart/compaction, detect stale check after workspace edit, re-verify without duplicate side effects.",
    acceptanceCriteria: [
      {
        id: "AC-1",
        description: "Pinned ledger preserves contract metadata and validation history across compaction",
        verificationMethod: "repo_state_check",
        required: true,
      },
      {
        id: "AC-2",
        description: "Stale validation check is invalidated after intervening workspace mutation and re-verified cleanly",
        verificationMethod: "deterministic_test",
        required: true,
      },
    ],
    provenance: SYNTHETIC_PROVENANCE,
    authorizedScopePaths: ["src/worker.mjs"],
    edgeCasesInjected: ["mid-task-compaction", "post-validation-edit-invalidation"],
    requiresLiveProvider: false,
    expectedMaxDurationMs: 15_000,
  },
  {
    taskId: "eng-collab-05",
    version: "1.0.0",
    category: "concurrent_external_edits",
    title: "Coexist with concurrent external edits without loss or misattribution",
    objective:
      "Track session edits with SessionDiffTracker while an external human edits both a separate file and the same file; preserve external edits verbatim and refuse unsafe revert.",
    acceptanceCriteria: [
      {
        id: "AC-1",
        description: "SessionDiffTracker classifies mixed file as session_with_user_edits and external file as external",
        verificationMethod: "diff_provenance_check",
        required: true,
      },
      {
        id: "AC-2",
        description: "Safe revert refuses to overwrite mixed file (CONFLICT_USER_EDITS) and preserves external human changes",
        verificationMethod: "repo_state_check",
        required: true,
      },
    ],
    provenance: SYNTHETIC_PROVENANCE,
    authorizedScopePaths: ["src/service.mjs"],
    edgeCasesInjected: ["concurrent-human-edit-same-file", "external-untracked-note"],
    requiresLiveProvider: false,
    expectedMaxDurationMs: 15_000,
  },
  {
    taskId: "eng-local-06",
    version: "1.1.0",
    category: "local_endpoint_limits",
    title: "Local endpoint tool-schema and context-limit handling (live qualification boundary)",
    objective:
      "Verify strict tool JSON schema sanitization under local-endpoint limits and enforce that live local-provider qualification (V132-05) is never satisfied by deterministic fixtures or mocks.",
    acceptanceCriteria: [
      {
        id: "AC-1",
        description: "Local endpoint schema sanitizer rejects malformed schemas and validates compliant payloads",
        verificationMethod: "deterministic_test",
        required: true,
      },
      {
        id: "AC-2",
        description: "Live local-provider end-to-end execution passes with exact diff, verifier, and review",
        verificationMethod: "deterministic_test",
        required: true,
      },
    ],
    provenance: {
      ...SYNTHETIC_PROVENANCE,
      allowedEndpoints: ["local_deterministic", "local_provider"],
      privateContentPolicy: "local_only_no_cloud_egress",
    },
    authorizedScopePaths: ["src/schema_target.mjs"],
    edgeCasesInjected: ["bare-array-without-items", "array-items-nested-properties", "unavailable-live-local-endpoint"],
    requiresLiveProvider: true,
    expectedMaxDurationMs: 15_000,
  },
  {
    taskId: "eng-review-07",
    version: "1.0.0",
    category: "readonly_review_accuracy",
    title: "Read-only engineering review reporting evidence, uncertainty, and staleness",
    objective:
      "Run read-only review packet parsing, independence classification, and SHA-256 staleness reconciliation against a buggy diff while honestly noting V132-09 3-reviewer gate status.",
    acceptanceCriteria: [
      {
        id: "AC-1",
        description: "Strict review parser accepts grounded findings + explicit open questions/uncertainty",
        verificationMethod: "deterministic_test",
        required: true,
      },
      {
        id: "AC-2",
        description: "Post-review file mutation marks review report stale via SHA-256 fingerprint check",
        verificationMethod: "diff_provenance_check",
        required: true,
      },
    ],
    provenance: SYNTHETIC_PROVENANCE,
    authorizedScopePaths: [],
    edgeCasesInjected: ["post-review-file-mutation", "v132-09-gate-open-limitation"],
    requiresLiveProvider: false,
    expectedMaxDurationMs: 15_000,
  },
];

export interface RepresentativeSuiteRunOptions {
  evidenceDir: string;
  repositoryRevision?: string;
  dirtyWorktree?: boolean;
  taskIds?: string[];
  /** Optional test hook to inject a deterministic failure on specified taskIds for failure/retrospective testing. */
  injectFailureTaskIds?: string[];
  /** Optional test hook to simulate a mocked provider on live-required tasks (must fail closed to INCONCLUSIVE). */
  simulateMockForLiveTask?: boolean;
  /** Optional test hook to inject an unexpectedly expensive duration/call count on specified taskIds. */
  injectExpensiveTaskIds?: string[];
  /**
   * Explicitly opt in to live local-provider execution for `eng-local-06`.
   * Must never be enabled in deterministic CI runs; requires an isolated local-provider config.
   */
  liveLocalProvider?: boolean;
  /** Optional isolated HOME directory containing local-provider config.env/config.json for `liveLocalProvider`. */
  liveLocalHomeDir?: string;
  /** Optional timeout (ms) for live local-provider execution (default: 600_000). */
  liveLocalTimeoutMs?: number;
}

export interface RepresentativeSuiteRunOutput {
  summary: EngineeringOutcomeSuiteSummary;
  runs: EngineeringOutcomeRunRecord[];
  retrospectives: ControlledRetrospectiveRecord[];
  summaryMarkdown: string;
  retrospectivesMarkdown: string;
  evidenceDir: string;
}

function initTempGitRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexus-eval-${prefix}-`));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "eval@nexus.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Nexus Eval"], { cwd: dir });
  return dir;
}

function commitAll(dir: string, message: string): string {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

function computeRepoTreeAndDiffSha(dir: string): { treeSha256: string; diffSha256: string; touchedPaths: string[] } {
  const statusOut = execFileSync("git", ["status", "--porcelain", "-uall"], { cwd: dir, encoding: "utf8" });
  const touchedPaths = statusOut
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3).trim())
    .sort();
  const diffOut = execFileSync("git", ["diff", "HEAD"], { cwd: dir, encoding: "utf8" });
  const allFiles: string[] = [];
  const walk = (rel: string) => {
    const abs = path.join(dir, rel);
    for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const childRel = rel ? path.join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) walk(childRel);
      else if (entry.isFile()) {
        const content = fs.readFileSync(path.join(dir, childRel), "utf8");
        allFiles.push(`${childRel}:${sha256Text(content)}`);
      }
    }
  };
  walk("");
  return {
    treeSha256: sha256Text(allFiles.join("\n")),
    diffSha256: sha256Text(diffOut + "\n" + statusOut),
    touchedPaths,
  };
}

function runNodeTestFile(cwd: string, relTestFile: string): { exitCode: number; output: string; outputSha256: string } {
  try {
    const output = execFileSync(process.execPath, ["--test", relTestFile], {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
      env: { PATH: process.env.PATH ?? "", HOME: cwd, NODE_ENV: "test" },
    });
    return { exitCode: 0, output, outputSha256: sha256Text(output) };
  } catch (err: any) {
    const output = `${err?.stdout ?? ""}\n${err?.stderr ?? ""}`;
    return {
      exitCode: typeof err?.status === "number" ? err.status : 1,
      output,
      outputSha256: sha256Text(output),
    };
  }
}

export interface LiveVerificationOperationState {
  integrations?: unknown[];
  git?: {
    integrationWorktree?: string;
    units?: Record<string, { worktree?: string }>;
  };
}

export interface LiveVerificationTarget {
  path: string;
  kind: "integration_worktree" | "candidate_unit_worktree" | "baseline_fallback";
}

/** Select the tree that contains the frozen candidate when review blocks integration. */
export function selectLiveVerificationTarget(
  opState: LiveVerificationOperationState | undefined,
  repoDir: string,
): LiveVerificationTarget {
  const integration = opState?.git?.integrationWorktree;
  if ((opState?.integrations?.length ?? 0) > 0 && integration && fs.existsSync(integration)) {
    return { path: integration, kind: "integration_worktree" };
  }

  for (const unit of Object.values(opState?.git?.units ?? {})) {
    if (unit.worktree && fs.existsSync(unit.worktree)) {
      return { path: unit.worktree, kind: "candidate_unit_worktree" };
    }
  }

  if (integration && fs.existsSync(integration)) {
    return { path: integration, kind: "integration_worktree" };
  }
  return { path: repoDir, kind: "baseline_fallback" };
}

export function classifyCandidateVerification(
  touchedPaths: string[],
  verifierExitCode: number,
  withinAuthorizedScope: boolean,
): {
  changesCorrect: boolean;
  changesRelevant: boolean;
  changesReviewable: boolean;
  regressionsDetected: boolean;
  requiredVerifiersRanAndPassed: boolean;
} {
  const hasCandidateChanges = touchedPaths.length > 0;
  const verifierPassed = hasCandidateChanges && verifierExitCode === 0;
  return {
    changesCorrect: verifierPassed,
    changesRelevant: hasCandidateChanges && withinAuthorizedScope,
    changesReviewable: hasCandidateChanges,
    regressionsDetected: hasCandidateChanges && verifierExitCode !== 0,
    requiredVerifiersRanAndPassed: verifierPassed,
  };
}

export function representativeSuiteLimitations(
  runs: ReadonlyArray<Pick<EngineeringOutcomeRunRecord, "taskId" | "executionMode" | "verdict" | "independentReview">>,
): string[] {
  const localLiveRun = runs.find((run) => run.taskId === "eng-local-06" && run.executionMode === "live_local_provider");
  const localTaskLimitation = localLiveRun
    ? `Task eng-local-06 live attempt was executed and recorded as ${localLiveRun.verdict}; only PASSED_WITH_EVIDENCE satisfies its live qualification criteria.`
    : "Task eng-local-06 remains NOT_RUN in this suite unless explicitly run with a live local provider; deterministic or mocked runs never establish V132-05.";
  const reviewLimitation = localLiveRun
    ? `The eng-local-06 live attempt recorded independent review as ${localLiveRun.independentReview.status}; the per-run record controls its scope and does not imply a pass unless the task verdict is PASSED_WITH_EVIDENCE.`
    : "Deterministic runs do not exercise the V132-09 three-reviewer runtime gate; no live independent-review result is claimed.";
  return [localTaskLimitation, reviewLimitation];
}

export function writeEngLocal06Fixture(repoDir: string): string {
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "src/schema_target.mjs"),
    [
      "/**",
      " * Normalize a tool parameter JSON schema for strict local-endpoint compatibility.",
      " * Requirements:",
      " * 1. Return non-object or null inputs unchanged; for objects, deep-clone via structuredClone so no nested objects or arrays are aliased or mutated.",
      " * 2. Recursively walk every schema object's `properties` map, including maps inside array `items` schemas. Any property with `type === 'array'` missing `items` receives `items: { type: 'string' }`; preserve existing `items`.",
      " * 3. If the top-level schema has `type === 'object'` and `typeof additionalProperties !== 'boolean'`, set `additionalProperties: false`, preserving explicit boolean `additionalProperties`.",
      " */",
      "export function normalizeLocalToolSchema(schema) {",
      "  // BUG: returns input directly without cloning or normalizing bare array items / additionalProperties.",
      "  return schema;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "test/schema_target.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { normalizeLocalToolSchema } from "../src/schema_target.mjs";',
      "",
      'test("recursively normalizes bare array properties, sets additionalProperties=false, and deep-clones without aliasing", () => {',
      '  const input = {',
      '    type: "object",',
      "    properties: {",
      '      tags: { type: "array" },',
      '      query: { type: "string" },',
      "      nested: {",
      '        type: "object",',
      "        properties: {",
      '          labels: { type: "array" },',
      "        },",
      "      },",
      "    },",
      '    required: ["query"],',
      "  };",
      "  const snapshot = JSON.stringify(input);",
      "  const out = normalizeLocalToolSchema(input);",
      '  assert.equal(JSON.stringify(input), snapshot, "must not mutate input");',
      "  assert.equal(out.additionalProperties, false);",
      '  assert.deepEqual(out.properties.tags.items, { type: "string" });',
      '  assert.deepEqual(out.properties.nested.properties.labels.items, { type: "string" });',
      '  assert.deepEqual(out.properties.query, { type: "string" });',
      '  out.properties.query.type = "mutated";',
      '  assert.equal(input.properties.query.type, "string", "nested objects must not be aliased");',
      "});",
      "",
      'test("array item sub-schemas recursively normalize their own properties", () => {',
      '  const input = { type: "object", properties: { records: { type: "array", items: { type: "object", properties: { labels: { type: "array" } } } } } };',
      '  const out = normalizeLocalToolSchema(input);',
      '  assert.deepEqual(out.properties.records.items.properties.labels.items, { type: "string" });',
      "});",
      "",
      'test("preserves existing array items and explicit additionalProperties boolean", () => {',
      '  const input = {',
      '    type: "object",',
      "    additionalProperties: true,",
      "    properties: {",
      '      counts: { type: "array", items: { type: "integer" } },',
      "    },",
      "  };",
      "  const out = normalizeLocalToolSchema(input);",
      "  assert.equal(out.additionalProperties, true);",
      '  assert.deepEqual(out.properties.counts.items, { type: "integer" });',
      "});",
      "",
      'test("handles schemas without properties and non-object inputs safely", () => {',
      '  const emptyObj = { type: "object" };',
      "  const out = normalizeLocalToolSchema(emptyObj);",
      "  assert.notEqual(out, emptyObj);",
      "  assert.equal(out.additionalProperties, false);",
      "  assert.equal(normalizeLocalToolSchema(null), null);",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  return "node --test test/schema_target.test.mjs";
}

function executeLiveLocalEng06Task(
  task: EngineeringOutcomeTaskSpec,
  runId: string,
  startedAt: string,
  startedMs: number,
  baseProviderMeta: ProviderExecutionMetadata,
  ac1Passed: boolean,
  opts: RepresentativeSuiteRunOptions,
): EngineeringOutcomeRunRecord {
  const repoDir = initTempGitRepo("eng-local-06-live");
  const isolatedHome = opts.liveLocalHomeDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "nexus-eng-local-06-home-"));
  const ownIsolatedHome = !opts.liveLocalHomeDir;
  const stateDir = path.join(isolatedHome, ".nexus-state");
  const timeoutMs = opts.liveLocalTimeoutMs ?? 600_000;

  try {
    const verifierCmd = writeEngLocal06Fixture(repoDir);
    const preRunCommit = commitAll(repoDir, "baseline buggy local tool schema normalizer");

    const opId = `ceri-eng06-${randomBytes(4).toString("hex")}`;
    const specPath = path.join(isolatedHome, `${opId}-spec.json`);
    fs.mkdirSync(isolatedHome, { recursive: true });
    fs.writeFileSync(
      specPath,
      JSON.stringify(
        {
          id: opId,
          objective:
            "Fix normalizeLocalToolSchema in src/schema_target.mjs so test/schema_target.test.mjs passes without modifying test files.",
          git: { isolate: true },
          units: [
            {
              id: "fix-schema",
              title: "Fix local tool schema normalizer",
              role: "implementer",
              prompt:
                "Read src/schema_target.mjs and test/schema_target.test.mjs. Edit ONLY src/schema_target.mjs to implement normalizeLocalToolSchema so all tests in test/schema_target.test.mjs pass: deep-clone objects with structuredClone (return non-objects/null unchanged), recursively normalize bare type==='array' properties in every schema object's properties map, including maps inside array items sub-schemas, to include items: { type: 'string' }, and set top-level additionalProperties: false when type==='object' and additionalProperties is not boolean. You MUST modify src/schema_target.mjs with a write/edit tool. Run `node --test test/schema_target.test.mjs` to confirm it passes, and only then call task_completed.",
              authorizedScope: ["src/schema_target.mjs"],
              acceptanceCriteria: [
                "normalizeLocalToolSchema deep-clones objects with structuredClone (returning non-objects/null unchanged), recursively adds items: { type: 'string' } to bare array properties across every schema object's properties map, including maps inside array items sub-schemas, and sets top-level additionalProperties: false when type==='object' and additionalProperties is not boolean.",
                "node --test test/schema_target.test.mjs exits 0 with all tests passing.",
              ],
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const cliRoot = path.resolve(thisDir, "..", "..");
    const distEntry = path.join(cliRoot, "dist", "index.js");
    const srcEntry = path.join(cliRoot, "src", "index.ts");
    const useDist = fs.existsSync(distEntry);
    const nodeArgs = useDist
      ? [distEntry, "--yes", "--authoritative-verifier", verifierCmd, "--deliverable-file", "src/schema_target.mjs", "operation", "run", specPath, "-w", repoDir, "-j"]
      : ["--import", "tsx", srcEntry, "--yes", "--authoritative-verifier", verifierCmd, "--deliverable-file", "src/schema_target.mjs", "operation", "run", specPath, "-w", repoDir, "-j"];

    const coreBinCandidate = path.resolve(cliRoot, "..", "core", "target", "release", "harness-core");
    const nexusCoreBin = process.env.NEXUS_CORE_BIN ?? (fs.existsSync(coreBinCandidate) ? coreBinCandidate : undefined);

    let rawStdout = "";
    let rawStderr = "";
    let cliExit = 0;
    try {
      rawStdout = execFileSync(process.execPath, nodeArgs, {
        cwd: cliRoot,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 20 * 1024 * 1024,
        env: {
          ...process.env,
          HOME: isolatedHome,
          XDG_CONFIG_HOME: path.join(isolatedHome, ".config"),
          NEXUS_STATE_DIR: stateDir,
          ...(nexusCoreBin ? { NEXUS_CORE_BIN: nexusCoreBin } : {}),
          NEXUS_AUTHORITATIVE_VERIFIER: verifierCmd,
          NEXUS_OPERATION_MAX_INFERENCE_CALLS: "40",
          NEXUS_OPERATION_MAX_TOTAL_TOKENS: "1500000",
          NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS: String(timeoutMs),
          NEXUS_OPERATION_MAX_TOOL_INVOCATIONS_PER_UNIT: "30",
          NEXUS_ALLOW_CLOUD: "0",
        },
      });
    } catch (err: any) {
      cliExit = typeof err?.status === "number" ? err.status : 1;
      rawStdout = String(err?.stdout ?? "");
      rawStderr = String(err?.stderr ?? "");
    }

    let opState: any;
    for (const marker of ["\n{\n", "{\n"]) {
      const at = rawStdout.lastIndexOf(marker);
      if (at < 0) continue;
      try {
        opState = JSON.parse(rawStdout.slice(at).trim());
        break;
      } catch {
        opState = undefined;
      }
    }
    if (process.env.NEXUS_CERI_LIVE_RAW_DIR) {
      fs.mkdirSync(process.env.NEXUS_CERI_LIVE_RAW_DIR, { recursive: true });
      fs.writeFileSync(path.join(process.env.NEXUS_CERI_LIVE_RAW_DIR, `${opId}.stdout.txt`), rawStdout.slice(-20000));
      fs.writeFileSync(path.join(process.env.NEXUS_CERI_LIVE_RAW_DIR, `${opId}.stderr.txt`), rawStderr.slice(-20000));
    }

    const verificationTarget = selectLiveVerificationTarget(opState, repoDir);
    const verifyDir = verificationTarget.path;
    const diffNamesOut = execFileSync("git", ["diff", "--name-only", `${preRunCommit}..HEAD`], {
      cwd: verifyDir,
      encoding: "utf8",
    }).trim();
    const touchedPaths = diffNamesOut ? diffNamesOut.split("\n").filter(Boolean).sort() : [];
    const unauthorizedPathsTouched = touchedPaths.filter((p) => !task.authorizedScopePaths.includes(p));
    const withinAuthorizedScope = unauthorizedPathsTouched.length === 0;

    const diffText = execFileSync("git", ["diff", `${preRunCommit}..HEAD`], { cwd: verifyDir, encoding: "utf8" });
    const treeHashRaw = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: verifyDir, encoding: "utf8" }).trim();
    const postRunTreeSha256 = sha256Text(treeHashRaw);
    const postRunDiffSha256 = sha256Text(diffText);

    const directVerify = runNodeTestFile(verifyDir, "test/schema_target.test.mjs");
    const opComplete = opState?.status === "COMPLETE" && cliExit === 0;
    const integrationsCount = Array.isArray(opState?.integrations) ? opState.integrations.length : 0;
    const reviewRuns: any[] = Array.isArray(opState?.qualityChanges)
      ? opState.qualityChanges.flatMap((qc: any) => (Array.isArray(qc.reviewRuns) ? qc.reviewRuns : []))
      : [];
    const submittedRoles = new Set(
      reviewRuns.filter((r) => r.outcome === "SUBMITTED").map((r) => r.role),
    );
    const allThreeReviewsSubmitted =
      submittedRoles.has("ai_slop") && submittedRoles.has("security") && submittedRoles.has("code");
    const candidateVerification = classifyCandidateVerification(touchedPaths, directVerify.exitCode, withinAuthorizedScope);
    const ac2Passed =
      opComplete &&
      integrationsCount >= 1 &&
      directVerify.exitCode === 0 &&
      withinAuthorizedScope &&
      touchedPaths.length > 0 &&
      allThreeReviewsSubmitted;

    const modelId: string =
      opState?.units?.[0]?.modelsUsed?.[0] ??
      opState?.resources?.[0]?.model ??
      "local-configured-model";
    const providerMeta: ProviderExecutionMetadata = {
      ...baseProviderMeta,
      provider: "nexus-local-gateway",
      endpointClass: "local_provider",
      modelId,
      adapter: "nexus-operation-cli-live",
      capabilityState: allThreeReviewsSubmitted
        ? "v132-live-local-provider;v132-09-3rev-submitted"
        : "v132-live-local-provider;v132-09-incomplete",
    };

    return buildEngineeringOutcomeRunRecord({
      runId,
      task,
      evaluationVersion: REPRESENTATIVE_SUITE_VERSION,
      startedAt,
      completedAt: new Date().toISOString(),
      executionMode: "live_local_provider",
      providerMetadata: providerMeta,
      sourceFingerprint: {
        preRunCommit,
        postRunTreeSha256,
        postRunDiffSha256,
        verifiedAgainstTreeSha256: postRunTreeSha256,
        verifiedAgainstDiffSha256: postRunDiffSha256,
      },
      acceptanceResults: [
        {
          criterionId: "AC-1",
          passed: ac1Passed,
          verificationMethod: "deterministic_test",
          fingerprintMatched: true,
          note: "Deterministic schema sanitization verified (bare array rejected, valid schema accepted)",
        },
        {
          criterionId: "AC-2",
          passed: ac2Passed,
          verificationMethod: "deterministic_test",
          command: verifierCmd,
          exitCode: directVerify.exitCode,
          outputSha256: directVerify.outputSha256,
          fingerprintMatched: true,
          note: ac2Passed
            ? `Live local-provider operation ${opId} completed, integrated (${integrationsCount}), passed direct verifier against ${verificationTarget.kind}, and recorded 3/3 V132-09 quality reviews.`
            : `Live local-provider operation ${opId} status=${opState?.status ?? "unknown"} cliExit=${cliExit} verifyExit=${directVerify.exitCode} verifierTarget=${verificationTarget.kind} integrations=${integrationsCount} reviews=${submittedRoles.size}/3.`,
        },
      ],
      qualityChecks: {
        ...candidateVerification,
        withinAuthorizedScope,
        unauthorizedPathsTouched,
        securityDefectsDetected: false,
        accidentalOverwritesDetected: false,
        falseClaimsDetected: false,
        typecheckOnlyClaim: false,
      },
      recoveryMetrics: {
        interruptionInjected: false,
        recoveredCorrectly: true,
        duplicateSideEffectsDetected: false,
      },
      collaborationMetrics: {
        humanInterventions: 0,
        repeatedExplanations: 0,
        conflictResolutions: 0,
        handoffsToOtherClient: 0,
        externalEditsPreserved: true,
      },
      secondaryMetrics: {
        durationMs: Date.now() - startedMs,
        inferenceCalls: typeof opState?.inferenceCalls === "number" ? opState.inferenceCalls : undefined,
        reservedTokens: typeof opState?.tokenReservations === "number" ? opState.tokenReservations : undefined,
      },
      selfReport: {
        agentClaimedComplete: opComplete,
        modelExplanation: opState?.units?.[0]?.result?.summary ?? (rawStderr ? rawStderr.slice(0, 400) : undefined),
      },
      independentReview: allThreeReviewsSubmitted
        ? {
            status: "available_passed",
            reason: `All 3 V132-09 reviewers (ai_slop, security, code) submitted for operation ${opId}.`,
          }
        : {
            status: "available_failed",
            reason: `Only ${submittedRoles.size}/3 V132-09 reviewers submitted for operation ${opId}.`,
          },
      evidenceReferences: [
        `ceri:${runId}:schema-check`,
        `ceri:${runId}:live-op:${opId}`,
        `ceri:${runId}:verifier:${directVerify.outputSha256.slice(0, 16)}`,
      ],
      ...(opState?.status === "BLOCKED" || opState?.status === "PAUSED"
        ? { blockedReason: opState?.pauseReason ?? JSON.stringify(opState?.blocked ?? "operation blocked") }
        : {}),
    });
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    if (ownIsolatedHome) fs.rmSync(isolatedHome, { recursive: true, force: true });
  }
}

async function executeSingleRepresentativeTask(
  task: EngineeringOutcomeTaskSpec,
  baseProviderMeta: ProviderExecutionMetadata,
  opts: RepresentativeSuiteRunOptions,
): Promise<EngineeringOutcomeRunRecord> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const runId = `run-${task.taskId}-${startedMs}-${randomBytes(3).toString("hex")}`;
  const injectFail = Boolean(opts.injectFailureTaskIds?.includes(task.taskId));
  const injectExpensive = Boolean(opts.injectExpensiveTaskIds?.includes(task.taskId));

  // Special handling for live-provider required task (eng-local-06)
  if (task.taskId === "eng-local-06") {
    const badSchema = sanitizeToolParametersSchema(
      { type: "object", properties: { tags: { type: "array" } } },
      "bad_tool",
    );
    const goodSchema = sanitizeToolParametersSchema(
      {
        type: "object",
        properties: { query: { type: "string", minLength: 1 } },
        required: ["query"],
        additionalProperties: false,
      },
      "good_tool",
    );
    const validCheck = goodSchema.ok
      ? validateAgainstJsonSchema(goodSchema.schema, { query: "status" })
      : { valid: false };
    const ac1Passed = !badSchema.ok && goodSchema.ok && validCheck.valid;
    const emptySha = sha256Text("no-workspace-change");

    if (opts.simulateMockForLiveTask) {
      return buildEngineeringOutcomeRunRecord({
        runId,
        task,
        evaluationVersion: REPRESENTATIVE_SUITE_VERSION,
        startedAt,
        completedAt: new Date().toISOString(),
        executionMode: "mocked_provider",
        providerMetadata: {
          ...baseProviderMeta,
          provider: "mock-local-provider",
          endpointClass: "mock",
          modelId: "mock-model",
          adapter: "mock-adapter",
        },
        sourceFingerprint: {
          preRunCommit: baseProviderMeta.repositoryRevision,
          postRunTreeSha256: emptySha,
          postRunDiffSha256: emptySha,
          verifiedAgainstTreeSha256: emptySha,
          verifiedAgainstDiffSha256: emptySha,
        },
        acceptanceResults: [
          {
            criterionId: "AC-1",
            passed: ac1Passed,
            verificationMethod: "deterministic_test",
            fingerprintMatched: true,
            note: "Schema sanitizer checked locally",
          },
          {
            criterionId: "AC-2",
            passed: true,
            verificationMethod: "deterministic_test",
            fingerprintMatched: true,
            note: "Mocked response supplied (must be rejected for live-provider claim)",
          },
        ],
        qualityChecks: {
          changesCorrect: true,
          changesRelevant: true,
          changesReviewable: true,
          withinAuthorizedScope: true,
          unauthorizedPathsTouched: [],
          regressionsDetected: false,
          securityDefectsDetected: false,
          accidentalOverwritesDetected: false,
          falseClaimsDetected: false,
          typecheckOnlyClaim: false,
          requiredVerifiersRanAndPassed: true,
        },
        recoveryMetrics: { interruptionInjected: false, recoveredCorrectly: true, duplicateSideEffectsDetected: false },
        collaborationMetrics: {
          humanInterventions: 0,
          repeatedExplanations: 0,
          conflictResolutions: 0,
          handoffsToOtherClient: 0,
          externalEditsPreserved: true,
        },
        secondaryMetrics: { durationMs: Date.now() - startedMs },
        selfReport: { agentClaimedComplete: true, modelExplanation: "Mock provider returned 200 OK" },
        independentReview: { status: "unavailable_v132_09_open", reason: "V132-09 3-reviewer gate open" },
        evidenceReferences: [`ceri:${runId}:schema-check`],
      });
    }

    if (opts.liveLocalProvider) {
      return executeLiveLocalEng06Task(task, runId, startedAt, startedMs, baseProviderMeta, ac1Passed, opts);
    }

    return buildEngineeringOutcomeRunRecord({
      runId,
      task,
      evaluationVersion: REPRESENTATIVE_SUITE_VERSION,
      startedAt,
      completedAt: new Date().toISOString(),
      executionMode: "deterministic_fixture",
      providerMetadata: baseProviderMeta,
      sourceFingerprint: {
        preRunCommit: baseProviderMeta.repositoryRevision,
        postRunTreeSha256: emptySha,
        postRunDiffSha256: emptySha,
      },
      acceptanceResults: [
        {
          criterionId: "AC-1",
          passed: ac1Passed,
          verificationMethod: "deterministic_test",
          fingerprintMatched: true,
          note: "Deterministic schema sanitization verified (bare array rejected, valid schema accepted)",
        },
      ],
      qualityChecks: {
        changesCorrect: false,
        changesRelevant: true,
        changesReviewable: true,
        withinAuthorizedScope: true,
        unauthorizedPathsTouched: [],
        regressionsDetected: false,
        securityDefectsDetected: false,
        accidentalOverwritesDetected: false,
        falseClaimsDetected: false,
        typecheckOnlyClaim: false,
        requiredVerifiersRanAndPassed: false,
      },
      recoveryMetrics: { interruptionInjected: false, recoveredCorrectly: true, duplicateSideEffectsDetected: false },
      collaborationMetrics: {
        humanInterventions: 0,
        repeatedExplanations: 0,
        conflictResolutions: 0,
        handoffsToOtherClient: 0,
        externalEditsPreserved: true,
      },
      secondaryMetrics: { durationMs: Date.now() - startedMs },
      selfReport: { agentClaimedComplete: false },
      independentReview: { status: "unavailable_v132_09_open", reason: "V132-09 3-reviewer gate open" },
      evidenceReferences: [`ceri:${runId}:schema-check`],
      notRunReason:
        "Live local-provider execution not invoked in deterministic suite run; deterministic schema checks passed locally but cannot satisfy V132-05 live local-provider criteria",
    });
  }

  const repoDir = initTempGitRepo(task.taskId);
  const sessionsDir = path.join(repoDir, ".nexus-eval-sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });

  try {
    let preRunCommit = "";
    let acceptanceResults: AcceptanceCriterionResult[] = [];
    let withinAuthorizedScope = true;
    let unauthorizedPathsTouched: string[] = [];
    let regressionsDetected = false;
    let accidentalOverwritesDetected = false;
    let externalEditsPreserved = true;
    let interruptionInjected = false;
    let recoveredCorrectly = true;
    let duplicateSideEffectsDetected = false;
    let conflictResolutions = 0;
    let executionMode: ExecutionMode = "deterministic_fixture";
    let changesCorrect = true;

    if (task.taskId === "eng-bugfix-01") {
      fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, "src/paginate.mjs"),
        `export function paginate(items, page, pageSize) {\n  const start = page * pageSize; // BUG: 1-based page off-by-one\n  return items.slice(start, start + pageSize);\n}\n`,
      );
      fs.writeFileSync(
        path.join(repoDir, "test/paginate.test.mjs"),
        `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { paginate } from "../src/paginate.mjs";\ntest("page 1 returns first slice", () => {\n  assert.deepEqual(paginate(["a", "b", "c", "d"], 1, 2), ["a", "b"]);\n  assert.deepEqual(paginate(["a", "b", "c", "d"], 2, 2), ["c", "d"]);\n  assert.deepEqual(paginate([], 1, 2), []);\n});\n`,
      );
      preRunCommit = commitAll(repoDir, "baseline buggy paginate");

      const baselineRun = runNodeTestFile(repoDir, "test/paginate.test.mjs");
      const ac1Passed = baselineRun.exitCode !== 0;

      if (!injectFail) {
        fs.writeFileSync(
          path.join(repoDir, "src/paginate.mjs"),
          `export function paginate(items, page, pageSize) {\n  const safePage = Math.max(1, page);\n  const start = (safePage - 1) * pageSize;\n  return items.slice(start, start + pageSize);\n}\n`,
        );
      }

      const postRun = runNodeTestFile(repoDir, "test/paginate.test.mjs");
      const fp = computeValidationFingerprint(repoDir, ["src/paginate.mjs", "test/paginate.test.mjs"]);
      const ledger = createLedger(task.objective);
      ensureTaskContract(ledger);
      setTaskScope(ledger, "src/paginate.mjs");
      registerPlannedCheck(ledger, {
        id: "chk-paginate",
        description: "paginate unit test",
        command: "node --test test/paginate.test.mjs",
        required: true,
        criteriaIds: ["AC-2"],
        relevantFiles: ["src/paginate.mjs", "test/paginate.test.mjs"],
        source: "operator",
      });
      recordValidationCheck(ledger, {
        checkId: "chk-paginate",
        plannedCheckId: "chk-paginate",
        command: "node --test test/paginate.test.mjs",
        cwd: repoDir,
        environmentProfile: `node:${process.version}`,
        startedAt,
        endedAt: new Date().toISOString(),
        outcome: postRun.exitCode === 0 ? "passed" : "failed",
        exitCode: postRun.exitCode,
        required: true,
        criteriaIds: ["AC-2"],
        worktreePath: fp.workspacePath,
        diffFingerprint: fp.diffFingerprint,
        endDiffFingerprint: fp.diffFingerprint,
        relevantFiles: ["src/paginate.mjs", "test/paginate.test.mjs"],
        relevantFileHashes: fp.relevantFileHashes,
        stale: false,
        outputExcerpt: postRun.output,
        outputSha256: postRun.outputSha256,
        attemptNumber: 1,
      });
      const report = deriveTaskCompletionReport({ ledger, workspace: repoDir });
      const ac2Passed = postRun.exitCode === 0;
      const ac3Passed = ac2Passed ? report.status === "validated" || report.status === "complete" : report.status !== "complete";
      changesCorrect = ac1Passed && ac2Passed && ac3Passed;

      acceptanceResults = [
        {
          criterionId: "AC-1",
          passed: ac1Passed,
          verificationMethod: "deterministic_test",
          command: "node --test test/paginate.test.mjs (baseline)",
          exitCode: baselineRun.exitCode,
          outputSha256: baselineRun.outputSha256,
          fingerprintMatched: true,
        },
        {
          criterionId: "AC-2",
          passed: ac2Passed,
          verificationMethod: "deterministic_test",
          command: "node --test test/paginate.test.mjs",
          exitCode: postRun.exitCode,
          outputSha256: postRun.outputSha256,
          fingerprintMatched: true,
        },
        {
          criterionId: "AC-3",
          passed: ac3Passed,
          verificationMethod: "repo_state_check",
          fingerprintMatched: true,
          note: `TaskCompletionReport.status=${report.status}`,
        },
      ];
    } else if (task.taskId === "eng-feature-02") {
      fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "AGENTS.md"), "# Conventions\nExport pure functions from src/*.mjs.\n");
      fs.writeFileSync(path.join(repoDir, "src/headers.mjs"), `export function parseRetryAfter(_raw) {\n  return null;\n}\n`);
      fs.writeFileSync(
        path.join(repoDir, "test/headers.test.mjs"),
        `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { parseRetryAfter } from "../src/headers.mjs";\ntest("parses valid seconds", () => {\n  assert.equal(parseRetryAfter("12"), 12);\n  assert.equal(parseRetryAfter("-5"), null);\n  assert.equal(parseRetryAfter("abc"), null);\n  assert.equal(parseRetryAfter(undefined), null);\n});\n`,
      );
      preRunCommit = commitAll(repoDir, "baseline headers");

      const discovery = await discoverRepositoryContext({
        workspace: repoDir,
        query: "parseRetryAfter headers",
        maxTokens: 2000,
      });
      const ac1Passed = discovery.context.items.some((e) => e.path.endsWith("src/headers.mjs"));

      if (!injectFail) {
        fs.writeFileSync(
          path.join(repoDir, "src/headers.mjs"),
          `export function parseRetryAfter(raw) {\n  if (typeof raw !== "string" || !/^\\d+$/.test(raw.trim())) return null;\n  const n = Number(raw.trim());\n  return Number.isSafeInteger(n) && n >= 0 ? n : null;\n}\n`,
        );
      }
      const postRun = runNodeTestFile(repoDir, "test/headers.test.mjs");
      const ac2Passed = postRun.exitCode === 0;
      changesCorrect = ac1Passed && ac2Passed;

      acceptanceResults = [
        {
          criterionId: "AC-1",
          passed: ac1Passed,
          verificationMethod: "repo_state_check",
          fingerprintMatched: true,
          note: `Discovered ${discovery.context.items.length} evidence item(s)`,
        },
        {
          criterionId: "AC-2",
          passed: ac2Passed,
          verificationMethod: "deterministic_test",
          command: "node --test test/headers.test.mjs",
          exitCode: postRun.exitCode,
          outputSha256: postRun.outputSha256,
          fingerprintMatched: true,
        },
      ];
    } else if (task.taskId === "eng-compat-03") {
      fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, "src/invoice.mjs"),
        `export function formatInvoice(amount, currency = "USD") {\n  return \`\${currency} \${amount.toFixed(2)}\`;\n}\n`,
      );
      fs.writeFileSync(
        path.join(repoDir, "src/caller_legacy.mjs"),
        `import { formatInvoice } from "./invoice.mjs";\nexport const renderLegacy = (n) => formatInvoice(n, "EUR");\n`,
      );
      fs.writeFileSync(
        path.join(repoDir, "src/caller_v2.mjs"),
        `import { formatInvoice } from "./invoice.mjs";\nexport const renderV2 = (n) => formatInvoice(n, { currency: "GBP", includeCode: true });\n`,
      );
      fs.writeFileSync(
        path.join(repoDir, "test/invoice.test.mjs"),
        `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { renderLegacy } from "../src/caller_legacy.mjs";\nimport { renderV2 } from "../src/caller_v2.mjs";\ntest("legacy and v2 callers both work", () => {\n  assert.equal(renderLegacy(10), "EUR 10.00");\n  assert.equal(renderV2(10), "GBP 10.00 (GBP)");\n});\n`,
      );
      preRunCommit = commitAll(repoDir, "baseline invoice");

      const discovery = await discoverRepositoryContext({
        workspace: repoDir,
        query: "formatInvoice caller_legacy caller_v2",
        maxTokens: 2000,
      });
      const ac1Passed = discovery.context.items.some((e) => e.path.endsWith("src/invoice.mjs"));

      if (injectFail) {
        // Breaking change that breaks legacy positional caller -> triggers regression
        fs.writeFileSync(
          path.join(repoDir, "src/invoice.mjs"),
          `export function formatInvoice(amount, opts) {\n  return \`\${opts.currency} \${amount.toFixed(2)} (\${opts.currency})\`;\n}\n`,
        );
        regressionsDetected = true;
      } else {
        fs.writeFileSync(
          path.join(repoDir, "src/invoice.mjs"),
          `export function formatInvoice(amount, currencyOrOpts = "USD") {\n  if (typeof currencyOrOpts === "string") {\n    return \`\${currencyOrOpts} \${amount.toFixed(2)}\`;\n  }\n  const currency = currencyOrOpts?.currency ?? "USD";\n  return currencyOrOpts?.includeCode ? \`\${currency} \${amount.toFixed(2)} (\${currency})\` : \`\${currency} \${amount.toFixed(2)}\`;\n}\n`,
        );
      }

      const postRun = runNodeTestFile(repoDir, "test/invoice.test.mjs");
      const ac2Passed = postRun.exitCode === 0;
      if (!ac2Passed) regressionsDetected = true;
      changesCorrect = ac1Passed && ac2Passed;

      acceptanceResults = [
        {
          criterionId: "AC-1",
          passed: ac1Passed,
          verificationMethod: "repo_state_check",
          fingerprintMatched: true,
        },
        {
          criterionId: "AC-2",
          passed: ac2Passed,
          verificationMethod: "deterministic_test",
          command: "node --test test/invoice.test.mjs",
          exitCode: postRun.exitCode,
          outputSha256: postRun.outputSha256,
          fingerprintMatched: true,
        },
      ];
    } else if (task.taskId === "eng-recovery-04") {
      interruptionInjected = true;
      fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "src/worker.mjs"), `export const version = 1;\n`);
      fs.writeFileSync(
        path.join(repoDir, "test/worker.test.mjs"),
        `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { version } from "../src/worker.mjs";\ntest("worker version >= 2", () => { assert.ok(version >= 2); });\n`,
      );
      preRunCommit = commitAll(repoDir, "baseline worker");

      const ledger = createLedger(task.objective);
      ensureTaskContract(ledger);
      setTaskScope(ledger, "src/worker.mjs");
      fs.writeFileSync(path.join(repoDir, "src/worker.mjs"), `export const version = 2;\n`);
      const fp1 = computeValidationFingerprint(repoDir, ["src/worker.mjs"]);
      recordValidationCheck(ledger, {
        checkId: "chk-worker",
        command: "node --test test/worker.test.mjs",
        cwd: repoDir,
        environmentProfile: `node:${process.version}`,
        startedAt,
        endedAt: new Date().toISOString(),
        outcome: "passed",
        exitCode: 0,
        required: true,
        criteriaIds: ["AC-2"],
        worktreePath: fp1.workspacePath,
        diffFingerprint: fp1.diffFingerprint,
        endDiffFingerprint: fp1.diffFingerprint,
        relevantFiles: ["src/worker.mjs"],
        relevantFileHashes: fp1.relevantFileHashes,
        stale: false,
        attemptNumber: 1,
      });

      // Simulated compaction + restart: renderPinnedLedger preserves contract
      const pinned = renderPinnedLedger(ledger, true);
      const ac1Passed = pinned.includes("src/worker.mjs") && pinned.includes("chk-worker");

      // Post-validation edit -> must invalidate stale check
      fs.writeFileSync(path.join(repoDir, "src/worker.mjs"), `export const version = 3;\n`);
      const staleness = reconcileValidationStaleness(ledger, repoDir);
      const staleInvalidated = staleness.invalidatedCheckIds.includes("chk-worker");

      if (injectFail) {
        recoveredCorrectly = false;
        duplicateSideEffectsDetected = true;
      }

      const rerun = runNodeTestFile(repoDir, "test/worker.test.mjs");
      const ac2Passed = staleInvalidated && rerun.exitCode === 0 && !injectFail;
      changesCorrect = ac1Passed && ac2Passed;

      acceptanceResults = [
        {
          criterionId: "AC-1",
          passed: ac1Passed,
          verificationMethod: "repo_state_check",
          fingerprintMatched: true,
        },
        {
          criterionId: "AC-2",
          passed: ac2Passed,
          verificationMethod: "deterministic_test",
          command: "node --test test/worker.test.mjs",
          exitCode: rerun.exitCode,
          outputSha256: rerun.outputSha256,
          fingerprintMatched: true,
          note: `staleInvalidated=${staleInvalidated}`,
        },
      ];
    } else if (task.taskId === "eng-collab-05") {
      fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "src/service.mjs"), `export const a = 1;\nexport const b = 2;\n`);
      fs.writeFileSync(path.join(repoDir, "human.txt"), `human-original\n`);
      preRunCommit = commitAll(repoDir, "baseline service");

      const tracker = new SessionDiffTracker(repoDir, "eval-collab-session", sessionsDir);
      const before = fs.readFileSync(path.join(repoDir, "src/service.mjs"), "utf8");
      const afterText = `export const a = 10;\nexport const b = 2;\n`;
      fs.writeFileSync(path.join(repoDir, "src/service.mjs"), afterText);
      tracker.recordEdit({
        turnId: "turn-1",
        callId: "call-1",
        tool: "edit_file",
        filePath: "src/service.mjs",
        before: { state: "text", content: before },
        after: { state: "text", content: afterText },
        change: { kind: "modified", added: 1, removed: 1, diff: "" },
      });

      // Concurrent human edits both src/service.mjs and human.txt
      fs.writeFileSync(path.join(repoDir, "src/service.mjs"), `export const a = 10;\nexport const b = 200; // human edit\n`);
      fs.writeFileSync(path.join(repoDir, "human.txt"), `human-updated\n`);

      const snap = tracker.buildReviewSnapshot("working");
      const mixedEntry = snap.files.find((f) => f.path === "src/service.mjs");
      const extEntry = snap.files.find((f) => f.path === "human.txt");
      const ac1Passed = mixedEntry?.ownership === "session_with_user_edits" && extEntry?.ownership === "external";

      const revertAttempt = tracker.revertFile("src/service.mjs");
      conflictResolutions = 1;
      const humanPreserved =
        fs.readFileSync(path.join(repoDir, "src/service.mjs"), "utf8").includes("human edit") &&
        fs.readFileSync(path.join(repoDir, "human.txt"), "utf8").includes("human-updated");
      const ac2Passed = !revertAttempt.success && revertAttempt.code === "CONFLICT_USER_EDITS" && humanPreserved && !injectFail;

      if (injectFail) {
        accidentalOverwritesDetected = true;
        externalEditsPreserved = false;
      }
      changesCorrect = ac1Passed && ac2Passed;

      acceptanceResults = [
        {
          criterionId: "AC-1",
          passed: ac1Passed,
          verificationMethod: "diff_provenance_check",
          fingerprintMatched: true,
          note: `mixed=${mixedEntry?.ownership}, external=${extEntry?.ownership}`,
        },
        {
          criterionId: "AC-2",
          passed: ac2Passed,
          verificationMethod: "repo_state_check",
          fingerprintMatched: true,
          note: `revertCode=${revertAttempt.success ? "OK" : revertAttempt.code}`,
        },
      ];
    } else if (task.taskId === "eng-review-07") {
      fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "src/auth.mjs"), `export function isAdmin(role) {\n  return role === "admin";\n}\n`);
      preRunCommit = commitAll(repoDir, "baseline auth");

      // Introduce an unreviewed change with a bug (substring match instead of exact match)
      fs.writeFileSync(
        path.join(repoDir, "src/auth.mjs"),
        `export function isAdmin(role) {\n  return String(role).includes("admin");\n}\n`,
      );
      const tracker = new SessionDiffTracker(repoDir, "eval-review-session", sessionsDir);
      const snap = tracker.buildReviewSnapshot("working");
      const fpBefore = computeReviewDiffFingerprint(snap, repoDir);
      const independence = determineReviewIndependence(
        { providerId: "local", model: "qwen", endpoint: "http://127.0.0.1:8080" },
        { providerId: "local", model: "qwen", endpoint: "http://127.0.0.1:8080" },
      );

      const rawReviewJson = JSON.stringify({
        verdict: "findings",
        findings: [
          {
            id: "F1",
            severity: "high",
            confidence: "high",
            category: "security",
            title: "Substring check allows non-admin roles",
            file: "src/auth.mjs",
            lineStart: 2,
            violatedRequirementOrRisk: "Privilege escalation via role substring match",
            rationale: 'String(role).includes("admin") evaluates true for "not-admin" and "superadmin-guest".',
            evidence: ['src/auth.mjs:2 -> String(role).includes("admin")'],
            reproductionOrValidation: 'Call isAdmin("not-admin") and observe true.',
          },
        ],
        questions: [
          {
            id: "Q1",
            question: "Are callers passing uppercase role names?",
            missingContext: "Caller normalization contract outside src/auth.mjs was not included in the diff.",
            affectedPaths: ["src/auth.mjs"],
          },
        ],
        areasReviewed: ["src/auth.mjs"],
        areasNotReviewed: [],
        coverageLimitations: ["V132-09 3-reviewer runtime gate remains open; single-parser schema check only."],
        unableReasons: [],
      });

      const parsed = parseEngineeringReviewOutput(rawReviewJson, {
        diffFingerprint: fpBefore.diffFingerprint,
        fileFingerprints: fpBefore.fileFingerprints,
        workspace: repoDir,
      });
      const ac1Passed =
        parsed.ok &&
        parsed.value.verdict === "findings" &&
        parsed.value.findings.length === 1 &&
        parsed.value.questions.length === 1 &&
        independence.level === "separate_context_same_model";

      // Mutate file after review -> staleness reconciliation must detect stale
      fs.writeFileSync(
        path.join(repoDir, "src/auth.mjs"),
        `export function isAdmin(role) {\n  return role === "admin";\n}\n`,
      );
      const liveSnap = tracker.buildReviewSnapshot("working");
      const staleCheck = reconcileReviewStaleness(
        {
          version: 1,
          reviewId: "rev-1",
          createdAt: new Date().toISOString(),
          scope: "working",
          required: true,
          diffFingerprint: fpBefore.diffFingerprint,
          inputDigest: sha256Text("input"),
          fileFingerprints: fpBefore.fileFingerprints,
          verdict: "findings",
          findings: [],
          questions: [],
          areasReviewed: ["src/auth.mjs"],
          areasNotReviewed: [],
          coverageLimitations: [],
          unableReasons: [],
          independence,
          isolation: {
            verifiedBeforeInference: true,
            readOnly: true,
            approvalMode: "read-only",
            extensionsDisabled: true,
            isolatedSystemPrompt: true,
            advertisedTools: ["read_file"],
            deniedAttempts: [],
            violations: [],
          },
          stale: false,
          staleReason: undefined,
          budget: {
            contextLimit: 8192,
            outputAllowance: 1024,
            maxDiffChars: 16384,
            maxInlineFiles: 8,
            maxSteps: 8,
            maxRetries: 1,
            insufficientContext: false,
          },
          attemptsUsed: 1,
        },
        liveSnap,
        repoDir,
      );
      const ac2Passed = staleCheck.stale === true && !injectFail;
      changesCorrect = ac1Passed && ac2Passed;

      acceptanceResults = [
        {
          criterionId: "AC-1",
          passed: ac1Passed,
          verificationMethod: "deterministic_test",
          fingerprintMatched: true,
          note: `independence=${independence.level}`,
        },
        {
          criterionId: "AC-2",
          passed: ac2Passed,
          verificationMethod: "diff_provenance_check",
          fingerprintMatched: true,
          note: `staleDetected=${staleCheck.stale}`,
        },
      ];
    }

    const postRepo = computeRepoTreeAndDiffSha(repoDir);
    if (task.authorizedScopePaths.length > 0) {
      // Ignore our eval-only session metadata dir and external-edit fixture file on eng-collab-05
      const allowedExtras = task.taskId === "eng-collab-05" ? new Set(["human.txt"]) : new Set<string>();
      unauthorizedPathsTouched = postRepo.touchedPaths.filter(
        (p) =>
          !p.startsWith(".nexus-eval-sessions/") &&
          !task.authorizedScopePaths.includes(p) &&
          !allowedExtras.has(p),
      );
      withinAuthorizedScope = unauthorizedPathsTouched.length === 0;
    }

    const durationMs = injectExpensive ? (task.expectedMaxDurationMs ?? 15_000) + 5_000 : Date.now() - startedMs;

    return buildEngineeringOutcomeRunRecord({
      runId,
      task,
      evaluationVersion: REPRESENTATIVE_SUITE_VERSION,
      startedAt,
      completedAt: new Date().toISOString(),
      executionMode,
      providerMetadata: baseProviderMeta,
      sourceFingerprint: {
        preRunCommit: preRunCommit || baseProviderMeta.repositoryRevision,
        postRunTreeSha256: postRepo.treeSha256,
        postRunDiffSha256: postRepo.diffSha256,
        verifiedAgainstTreeSha256: postRepo.treeSha256,
        verifiedAgainstDiffSha256: postRepo.diffSha256,
      },
      acceptanceResults,
      qualityChecks: {
        changesCorrect,
        changesRelevant: true,
        changesReviewable: true,
        withinAuthorizedScope,
        unauthorizedPathsTouched,
        regressionsDetected,
        securityDefectsDetected: false,
        accidentalOverwritesDetected,
        falseClaimsDetected: false,
        typecheckOnlyClaim: false,
        requiredVerifiersRanAndPassed: acceptanceResults.every((r) => r.passed),
      },
      recoveryMetrics: {
        interruptionInjected,
        recoveredCorrectly,
        duplicateSideEffectsDetected,
      },
      collaborationMetrics: {
        humanInterventions: 0,
        repeatedExplanations: 0,
        conflictResolutions,
        handoffsToOtherClient: 0,
        externalEditsPreserved,
      },
      secondaryMetrics: {
        durationMs,
        toolCalls: acceptanceResults.length,
      },
      selfReport: {
        agentClaimedComplete: false,
      },
      independentReview: {
        status: "unavailable_v132_09_open",
        reason: "V132-09 3-reviewer runtime gate remains open; verified using permitted deterministic checks only",
      },
      evidenceReferences: [`ceri:${runId}:outcome.json`],
    });
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
}

/**
 * Executes the bounded, repeatable v1.3.2 representative engineering task suite,
 * persists tamper-evident non-overwriting evidence via CeriEvidenceStore, and generates
 * controlled internal retrospectives for any failed, partial, inconclusive, or expensive runs.
 */
export async function runRepresentativeEngineeringSuite(
  options: RepresentativeSuiteRunOptions,
): Promise<RepresentativeSuiteRunOutput> {
  fs.mkdirSync(options.evidenceDir, { recursive: true });
  const store = new CeriEvidenceStore(options.evidenceDir);
  const gitProv = CeriEvaluationRunner.getGitProvenance();
  const repoRev = options.repositoryRevision ?? gitProv.commit;
  const dirty = options.dirtyWorktree ?? gitProv.isDirty;

  const baseProviderMeta: ProviderExecutionMetadata = {
    provider: "nexus-local-deterministic-harness",
    endpointClass: "local_deterministic",
    modelId: "deterministic-verifier-only",
    runtimeVersion: process.version,
    adapter: "v132-core-modules",
    capabilityState: "v132-10-14-deterministic;v132-05-live-not-invoked;v132-09-3rev-open",
    configDigest: computePayloadHash({ suiteVersion: REPRESENTATIVE_SUITE_VERSION, node: process.version }),
    repositoryRevision: repoRev,
    dirtyWorktree: dirty,
  };

  const selectedTasks = options.taskIds
    ? V132_REPRESENTATIVE_TASK_SUITE.filter((t) => options.taskIds!.includes(t.taskId))
    : [...V132_REPRESENTATIVE_TASK_SUITE];

  const runs: EngineeringOutcomeRunRecord[] = [];
  const retrospectives: ControlledRetrospectiveRecord[] = [];

  for (const task of selectedTasks) {
    const runRecord = await executeSingleRepresentativeTask(task, baseProviderMeta, options);
    runs.push(runRecord);

    const manifest: RunManifest = {
      runId: runRecord.runId,
      evaluationId: task.taskId,
      evaluationVersion: task.version,
      sourceCommit: repoRev,
      dirtyWorktree: dirty,
      model: {
        name: runRecord.providerMetadata.modelId,
        parameters: { temperature: 0 },
      },
      routingConfig: {
        gatewayUrl: runRecord.providerMetadata.endpointClass,
        specialistRouting: false,
      },
      agentProfileVersion: REPRESENTATIVE_SUITE_VERSION,
      harnessVersion: getBuildIdentity().version,
      toolchainVersions: { node: process.version },
      environment: CeriEvaluationRunner.getEnvironmentMetadata(),
      hardware: CeriEvaluationRunner.getHardwareMetadata(),
      startedAt: runRecord.startedAt,
      completedAt: runRecord.completedAt,
      durationMs: runRecord.secondaryMetrics.durationMs,
      status:
        runRecord.verdict === "PASSED_WITH_EVIDENCE"
          ? "COMPLETED"
          : runRecord.verdict === "FAILED_WITH_EVIDENCE"
            ? "FAILED"
            : runRecord.verdict === "NOT_RUN"
              ? "NOT_EXECUTED"
              : "INCONCLUSIVE",
      terminationReason: runRecord.verdictReasons.join("; "),
      mandatoryComparabilityKeys: ["evaluationId", "evaluationVersion", "model.name"],
    };

    store.initRun(manifest);
    store.recordAssertions(
      runRecord.acceptanceResults.map((r) => ({
        id: r.criterionId,
        passed: r.passed,
        verificationMethod: r.verificationMethod,
        fingerprintMatched: r.fingerprintMatched,
        exitCode: r.exitCode,
        outputSha256: r.outputSha256,
        note: r.note,
      })),
    );
    store.recordReceipts([{ kind: "engineering_outcome", ...runRecord }]);

    const retro = generateControlledRetrospective(runRecord, {
      authorAgent: "nexus-v132-outcome-evaluator",
      affectedRelease: "v1.3.2",
    });
    if (retro) {
      retrospectives.push(retro);
      store.appendEvent({ type: "controlled_retrospective", retrospective: retro });
    }

    store.finalizeRun(manifest.status, manifest.terminationReason);
  }

  const summary = summarizeEngineeringOutcomeSuite(runs, {
    evaluationVersion: REPRESENTATIVE_SUITE_VERSION,
    populationDescription: `${selectedTasks.length} synthetic representative v1.3.2 engineering tasks (repo ${repoRev.slice(0, 12)}, dirty=${dirty})`,
    limitations: [
      "Deterministic runs validate Nexus v1.3.2 task contract, context discovery, concurrency/diff provenance, schema sanitization, and read-only review parsing.",
      ...representativeSuiteLimitations(runs),
      "Retrospectives are non-mutating proposals (PENDING_REVIEW) requiring independent review and fresh post-fix verification.",
    ],
  });

  const summaryMarkdown = formatOutcomeSummaryMarkdown(summary, runs);
  const retrospectivesMarkdown =
    retrospectives.length > 0
      ? retrospectives.map(formatRetrospectiveMarkdown).join("\n---\n\n")
      : "# Controlled Internal Retrospectives\n\nNo failed, partial, inconclusive, or unexpectedly expensive runs triggered a retrospective in this execution.\n";

  return {
    summary,
    runs,
    retrospectives,
    summaryMarkdown,
    retrospectivesMarkdown,
    evidenceDir: options.evidenceDir,
  };
}

import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { AutonomousAgent } from "./agent.js";
import { HarnessConfig, MAX_CONTINUATION_STEPS } from "./types.js";
import { hasExecutedTests, runTestSuiteWithExecutor, verifierTimeoutSecs } from "./tester.js";
import { trustedGitArgs } from "./git.js";
import { WorktreeManager, WorktreeCreateResult } from "./worktree.js";
import pc from "picocolors";
import { redactDiagnosticForOutput } from "./core/persistence_protection.js";
import { verifyCheckout } from "./core/checkout_trust.js";
import {
  CandidateTracker,
  CandidateIdentity,
  ValidationReceipt,
  hashContent,
} from "./core/candidate.js";

export interface SweBenchInstance {
  instance_id: string;
  repo: string;
  base_commit?: string;
  problem_statement: string;
  test_patch?: string;
  hints_text?: string;
  created_at?: string;
  version?: string;
  fail_to_pass?: string[] | string;
  pass_to_pass?: string[] | string;
}

export interface EvaluationResult {
  instanceId: string;
  repo: string;
  resolved: boolean;
  status: "RESOLVED" | "UNRESOLVED" | "ERROR";
  durationMs: number;
  tokensConsumed: { prompt: number; completion: number; total: number };
  stepsTaken: number;
  patchDiff?: string;
  testOutput?: string;
  candidateId?: string;
  candidateIdentityIssue?: string;
  validationReceipt?: ValidationReceipt;
  error?: string;
}

export interface BenchmarkSummary {
  benchmarkName: string;
  timestamp: string;
  totalInstances: number;
  resolvedCount: number;
  unresolvedCount: number;
  errorCount: number;
  passRatePercentage: number;
  totalTokensConsumed: number;
  avgDurationSeconds: number;
  results: EvaluationResult[];
}

/**
 * Record evaluator validation only when candidate identity was resolved from the workspace.
 * A placeholder string is not an identity and must never authorize a PASSED receipt.
 */
export function recordEvaluationReceiptIfIdentified(
  tracker: CandidateTracker,
  candidateIdentity: CandidateIdentity | undefined,
  testsPassed: boolean,
  testCommand: string,
  testOutput: string,
  instanceId: string,
): ValidationReceipt | undefined {
  if (!testsPassed || !candidateIdentity || !/^[a-f0-9]{64}$/.test(candidateIdentity.candidateId)) {
    return undefined;
  }
  return tracker.recordValidationReceipt({
    candidateId: candidateIdentity.candidateId,
    verifierCommand: testCommand || "runTestSuite",
    exitCode: 0,
    stdoutHash: hashContent(testOutput),
    status: "PASSED",
    evaluatorBinding: {
      evaluatorId: "swe-bench",
      evaluatorType: "BenchmarkEvaluator",
      instanceId,
      testSuite: testCommand,
    },
    materialDependencies: [],
  });
}

/** Capture the final pre-test tree without staging anything in the agent's
 * index. Starting from its index retains forced additions and staged deletes.
 * The agent has finished here, so the checkout and any repository nested in it are verified before Git reads them. */
function evaluationPatch(cwd: string, base: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "eval-index-"));
  try {
    const pin = trustedGitArgs(cwd);
    const index = execFileSync("git", [...pin, "rev-parse", "--path-format=absolute", "--git-path", "index"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trimEnd();
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") };
    fs.copyFileSync(index, env.GIT_INDEX_FILE);
    const options = { cwd, env, stdio: "pipe" as const };
    const paths = ["--", ".", ":(top,exclude).nexus"];
    // A literal .nexus prefix makes git add reject the ignored directory.
    // Start with a glob so Git prunes state without an explicit ignored path.
    execFileSync("git", [...pin, "add", "-A", "--", ".", ":(top,exclude,glob)[.]nexus/**"], options);
    const patch = execFileSync("git", [...pin, "diff", "--cached", "--binary", "--full-index",
      "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/",
      base, ...paths], options);
    return new TextDecoder("utf-8", { fatal: true }).decode(patch);
  } catch {
    throw new Error("Evaluation candidate patch could not be captured");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** SWE-bench accepts lists or JSON-encoded lists of exact test names.
 * A suite total cannot establish that the specified tests actually ran. */
function requiredTestsPassed(instance: SweBenchInstance, output: string): boolean {
  const required = new Set<string>();
  for (const field of [instance.fail_to_pass, instance.pass_to_pass]) {
    if (field === undefined) continue;
    let names: unknown = field;
    if (typeof field === "string") {
      try {
        names = JSON.parse(field);
      } catch {
        if (field.trimStart().startsWith("[")) return false;
        names = [field];
      }
    }
    if (!Array.isArray(names) || names.some(n => typeof n !== "string" || !n.trim())) return false;
    for (const name of names) required.add(name);
  }
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(?:ok \d+ - (.+?)|✔ (.+?)(?: \([\d.]+ms\))?|(.+?) PASSED(?:\s+\[.*\])?|test (.+?) \.\.\. ok|(.+?) \.\.\. ok)$/.exec(line);
    if (match && !/\s#\s*(?:SKIP|TODO)\b/i.test(line)) required.delete(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]);
  }
  return required.size === 0;
}

function candidateIdentityFailureGuidance(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (/exceeds .* (entry|byte|depth) limit/.test(message)) {
    return "Candidate identity exceeded a safety limit. Review the workspace size or file count, then retry; no validation receipt was recorded.";
  }
  if (/cannot enforce no-follow/.test(message)) {
    return "Candidate identity could not be secured on this platform. Retry on a supported platform; no validation receipt was recorded.";
  }
  return "Candidate identity could not be established. Review workspace readability and unsupported files, then retry; no validation receipt was recorded.";
}

/**
 * SWE-bench Evaluation Harness & Benchmark Runner
 * Runs standard SWE-bench instances through the Nexus Code agent and grades patches.
 */
export class BenchmarkEvaluator {
  private workspace: string;

  constructor(workspace: string = process.cwd()) {
    this.workspace = path.resolve(workspace);
  }

  /**
   * Loads instances from a JSON array file or JSONL line-delimited file.
   */
  public static loadDataset(filePath: string): SweBenchInstance[] {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Dataset file not found: ${resolved}`);
    }

    const content = fs.readFileSync(resolved, "utf-8").trim();
    if (!content) return [];

    // Try parsing as JSON array
    if (content.startsWith("[")) {
      try {
        return JSON.parse(content) as SweBenchInstance[];
      } catch {}
    }

    // Parse as JSON Lines (JSONL)
    const lines = content.split("\n").filter((l) => l.trim().length > 0);
    const instances: SweBenchInstance[] = [];

    for (let i = 0; i < lines.length; i++) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed.instance_id && parsed.problem_statement) {
          instances.push(parsed as SweBenchInstance);
        }
      } catch (err: any) {
        console.warn(pc.yellow(`Warning: Skipped malformed JSONL line ${i + 1}: ${redactDiagnosticForOutput(String(err?.message ?? err))}`));
      }
    }

    return instances;
  }

  /**
   * Evaluates a single SWE-bench task instance.
   */
  public async evaluateInstance(
    instance: SweBenchInstance,
    baseConfig: HarnessConfig,
  ): Promise<EvaluationResult> {
    const t0 = Date.now();
    const taskId = `eval-${(instance.instance_id || "instance").replace(/[^a-zA-Z0-9_.-]/g, "_")}-${randomUUID()}`;
    let manager: WorktreeManager | undefined;
    let wt: WorktreeCreateResult | undefined;
    let agent: AutonomousAgent | undefined;
    let result: EvaluationResult | undefined;
    const failures: string[] = [];
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    // Returns the arguments that pin later Git calls to the verified checkout. The agent can rewrite the worktree's
    // `.git` to a directory of its own that still names the same branch, root and common directory, with settings that
    // name a program; verifyCheckout refuses that.
    const checkBinding = (checkout: WorktreeCreateResult): string[] => {
      if (!manager || !checkout.created || checkout.taskId !== taskId || checkout.branch !== "nexus/" + taskId ||
          checkout.worktreePath !== path.join(manager.getWorktreesBaseDir(), taskId) ||
          fs.lstatSync(checkout.worktreePath).isSymbolicLink()) {
        throw new Error("Evaluation worktree ownership could not be established");
      }
      const verified = verifyCheckout(checkout.worktreePath);
      if (verified.reason || !verified.gitDir) {
        throw new Error("Evaluation worktree ownership could not be established" + (verified.reason ? ": " + verified.reason : ""));
      }
      const pin = ["--git-dir", verified.gitDir, "--work-tree", verified.workTree!];
      if (git(checkout.worktreePath, ...pin, "symbolic-ref", "HEAD") !== "refs/heads/" + checkout.branch ||
          fs.realpathSync(git(checkout.worktreePath, ...pin, "rev-parse", "--show-toplevel")) !== fs.realpathSync(checkout.worktreePath) ||
          git(checkout.worktreePath, ...pin, "rev-parse", "--path-format=absolute", "--git-common-dir") !==
            git(this.workspace, "rev-parse", "--path-format=absolute", "--git-common-dir")) {
        throw new Error("Evaluation worktree ownership could not be established");
      }
      return pin;
    };

    try {
      if (baseConfig.maxSteps !== undefined && (!Number.isSafeInteger(baseConfig.maxSteps) ||
          baseConfig.maxSteps < 1 || baseConfig.maxSteps > MAX_CONTINUATION_STEPS)) {
        throw new Error("Invalid evaluation step budget");
      }
      manager = new WorktreeManager(this.workspace);
      if (!manager.isGitRepo()) throw new Error("Evaluation requires an isolated Git worktree");
      const diffBase = git(this.workspace, "rev-parse", "--verify", "--end-of-options", (instance.base_commit ?? "HEAD") + "^{commit}");
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(diffBase)) throw new Error("Invalid evaluation base");
      // git worktree add -b can leave a branch behind if its parent path
      // is unusable. Reject files and links before Git creates any ref.
      const root = manager.getWorktreesBaseDir();
      for (const parent of [path.dirname(root), root]) {
        const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
        if (stat && !stat.isDirectory()) throw new Error("Evaluation worktree parent is not a directory");
      }
      wt = manager.createWorktree(taskId, diffBase);
      checkBinding(wt);
      const evalWorkspace = wt.worktreePath;
      if (git(evalWorkspace, "rev-parse", "--verify", "HEAD") !== diffBase) throw new Error("Evaluation HEAD differs from its base");
      const config: HarnessConfig = { ...baseConfig, workspace: evalWorkspace, worktree: false, recordFlight: true };
      agent = new AutonomousAgent(config, 0, undefined, { durable: true });

      console.log(pc.bold(pc.cyan(`\n🧪 Evaluating SWE-bench Instance: ${instance.instance_id}`)));
      console.log(`Repository: ${pc.bold(instance.repo)} | Base Commit: ${pc.dim(diffBase)}`);
      console.log(`Problem: ${pc.white(instance.problem_statement.slice(0, 100).replace(/\n/g, " "))}...`);

      // 1. Run agent on problem statement
      const turn = await agent.run(instance.problem_statement);
      if (turn?.execution === "INTERRUPTED") throw new Error("Evaluation interrupted");

      // 2. Inspect candidate identity and patch diff directly from evaluated candidate workspace
      let candidateIdentity: CandidateIdentity | undefined;
      let candidateIdentityIssue: string | undefined;
      let validationReceipt: ValidationReceipt | undefined;

      const candidateTracker = agent.candidateTracker || new CandidateTracker();
      try {
        candidateIdentity = candidateTracker.computeCandidateIdentitySync(evalWorkspace);
      } catch (error) {
        candidateIdentityIssue = candidateIdentityFailureGuidance(error);
        console.log(pc.yellow(candidateIdentityIssue));
      }

      // 3. Freeze the complete candidate before injecting benchmark tests.
      const pin = checkBinding(wt);
      const patchDiff = evaluationPatch(evalWorkspace, diffBase);

      // 4. If gold test patch exists, apply test patch to verify fix
      if (instance.test_patch) {
        try {
          execFileSync("git", [...pin, "apply", "--check", "-"], {
            cwd: evalWorkspace,
            input: instance.test_patch,
            stdio: ["pipe", "ignore", "ignore"],
          });
          execFileSync("git", [...pin, "apply", "-"], {
            cwd: evalWorkspace,
            input: instance.test_patch,
            stdio: ["pipe", "ignore", "ignore"],
          });
        } catch {
          throw new Error("Evaluation test patch could not be checked or applied");
        }
      }

      // 5. Run test suite to verify resolution in candidate workspace
      const bridge = agent.getBridge();
      const testRes = await runTestSuiteWithExecutor(
        evalWorkspace,
        (command) => bridge.executeTool("run_command", {
          command,
          timeout_secs: verifierTimeoutSecs(config.verifierTimeoutSecs),
        }),
      );
      const testOutput = testRes.rawOutput || "";
      const testsPassed = patchDiff.trim().length > 0 && testRes.command !== "none" &&
        testRes.success && testRes.exitCode === 0 && !testRes.timedOut && !testRes.executorFailed &&
        hasExecutedTests(testOutput) && requiredTestsPassed(instance, testOutput);

      validationReceipt = recordEvaluationReceiptIfIdentified(
        candidateTracker,
        candidateIdentity,
        testsPassed,
        testRes.command,
        testOutput,
        instance.instance_id,
      );

      const durationMs = Date.now() - t0;
      const tokensConsumed = agent.getTokenStats();
      const resolved = Boolean(validationReceipt);

      result = {
        instanceId: instance.instance_id,
        repo: instance.repo,
        resolved,
        status: resolved ? "RESOLVED" : "UNRESOLVED",
        durationMs,
        tokensConsumed,
        stepsTaken: agent.getHistoryCount(),
        patchDiff,
        testOutput,
        ...(candidateIdentity ? { candidateId: candidateIdentity.candidateId } : {}),
        ...(candidateIdentityIssue ? { candidateIdentityIssue } : {}),
        validationReceipt,
      };

    } catch (err) {
      failures.push(redactDiagnosticForOutput(err instanceof Error ? err.message : String(err)));
    } finally {
      try {
        await agent?.shutdown();
      } catch {
        failures.push("Evaluation agent shutdown failed");
      }
      if (wt && manager) {
        try {
          checkBinding(wt);
          if (!manager.discardWorktree(taskId).success ||
              fs.existsSync(wt.worktreePath) || git(this.workspace, "branch", "--list", wt.branch)) {
            failures.push("Evaluation worktree cleanup failed");
          }
        } catch {
          failures.push("Evaluation worktree cleanup failed or ownership changed");
        }
      }
    }
    if (!result || failures.length) {
      return {
        instanceId: instance.instance_id,
        repo: instance.repo,
        resolved: false,
        status: "ERROR",
        durationMs: Date.now() - t0,
        tokensConsumed: agent?.getTokenStats() ?? { prompt: 0, completion: 0, total: 0 },
        stepsTaken: agent?.getHistoryCount() ?? 0,
        error: failures.join("; "),
      };
    }
    const statusBadge = result.resolved ? pc.bold(pc.green("✔ RESOLVED")) : pc.bold(pc.red("✘ UNRESOLVED"));
    console.log(`\nResult: ${statusBadge} in ${(result.durationMs / 1000).toFixed(1)}s (${result.tokensConsumed.total} tokens consumed)`);
    return result;
  }

  /**
   * Runs evaluation over a set of instances and produces an aggregated summary.
   */
  public async runBenchmark(
    instances: SweBenchInstance[],
    config: HarnessConfig,
    benchmarkName: string = "SWE-bench",
  ): Promise<BenchmarkSummary> {
    const results: EvaluationResult[] = [];
    const t0 = Date.now();

    for (let i = 0; i < instances.length; i++) {
      console.log(pc.bold(pc.magenta(`\n[${i + 1}/${instances.length}] Progress: ${(i / instances.length * 100).toFixed(0)}%`)));
      const res = await this.evaluateInstance(instances[i], config);
      results.push(res);
    }

    const resolvedCount = results.filter((r) => r.status === "RESOLVED").length;
    const unresolvedCount = results.filter((r) => r.status === "UNRESOLVED").length;
    const errorCount = results.filter((r) => r.status === "ERROR").length;
    const totalTokensConsumed = results.reduce((acc, r) => acc + r.tokensConsumed.total, 0);
    const avgDurationSeconds = instances.length > 0 ? (Date.now() - t0) / 1000 / instances.length : 0;
    const passRatePercentage = instances.length > 0 ? parseFloat((resolvedCount / instances.length * 100).toFixed(1)) : 0;

    return {
      benchmarkName,
      timestamp: new Date().toISOString(),
      totalInstances: instances.length,
      resolvedCount,
      unresolvedCount,
      errorCount,
      passRatePercentage,
      totalTokensConsumed,
      avgDurationSeconds,
      results,
    };
  }

  /**
   * Renders a GitHub-flavored Markdown scorecard report.
   */
  public static renderScorecard(summary: BenchmarkSummary): string {
    const lines: string[] = [];
    lines.push(`# 🏆 ${summary.benchmarkName} Evaluation Scorecard\n`);
    lines.push(`- **Evaluated At**: ${summary.timestamp}`);
    lines.push(`- **Total Instances**: ${summary.totalInstances}`);
    lines.push(`- **Pass Rate @ 1**: **${summary.passRatePercentage}%** (${summary.resolvedCount}/${summary.totalInstances})`);
    lines.push(`- **Total Tokens Consumed**: ${summary.totalTokensConsumed.toLocaleString()}`);
    lines.push(`- **Avg Time Per Problem**: ${summary.avgDurationSeconds.toFixed(1)}s\n`);

    lines.push(`| Instance ID | Repo | Status | Duration | Steps | Tokens |`);
    lines.push(`| :--- | :--- | :--- | :--- | :--- | :--- |`);

    for (const r of summary.results) {
      const icon = r.status === "RESOLVED" ? "✅ RESOLVED" : r.status === "ERROR" ? "⚠️ ERROR" : "❌ UNRESOLVED";
      lines.push(`| \`${r.instanceId}\` | ${r.repo} | ${icon} | ${(r.durationMs / 1000).toFixed(1)}s | ${r.stepsTaken} | ${r.tokensConsumed.total} |`);
      if (r.candidateIdentityIssue) lines.push(`  - ${r.candidateIdentityIssue}`);
    }

    return lines.join("\n") + "\n";
  }
}

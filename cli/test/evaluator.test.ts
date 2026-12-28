/**
 * Benchmark Evaluator Candidate Binding Test Suite
 * Nexus Issue #12 — WP-04 (INC-05, DEC-02, CAND-001, VER-001, VER-005, F-02)
 */

import { test, describe } from "node:test";
import * as assert from "node:assert";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { execFileSync } from "node:child_process";

import { BenchmarkEvaluator, recordEvaluationReceiptIfIdentified, SweBenchInstance } from "../src/evaluator.js";
import { CandidateTracker } from "../src/core/candidate.js";
import { WorktreeManager } from "../src/worktree.js";
import { AutonomousAgent } from "../src/agent.js";
import { buildConfig } from "../src/config.js";

describe("WP-04: Evaluator Candidate Binding (VER-001, VER-005, F-02)", () => {
  const tmpRoot = path.join(os.tmpdir(), `nexus-eval-test-${Date.now()}-${process.pid}`);
  const repoRoot = path.join(tmpRoot, "repo");

  function initRepo(p: string) {
    fs.mkdirSync(p, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: p, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Nexus Evaluator Test"], { cwd: p, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "eval@nexus.local"], { cwd: p, stdio: "ignore" });

    fs.writeFileSync(path.join(p, "package.json"), JSON.stringify({ name: "eval-test", version: "1.0.0" }));
    fs.mkdirSync(path.join(p, "src"), { recursive: true });
    fs.writeFileSync(path.join(p, "src", "math.ts"), "export function add(a: number, b: number) { return a + b; }\n");
    execFileSync("git", ["add", "-A"], { cwd: p, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial commit"], { cwd: p, stdio: "ignore" });
  }

  initRepo(repoRoot);

  test("Evaluator loads dataset cleanly from JSON and JSONL formats", () => {
    const jsonPath = path.join(tmpRoot, "instances.json");
    const jsonlPath = path.join(tmpRoot, "instances.jsonl");

    const sampleInstances: SweBenchInstance[] = [
      {
        instance_id: "test-org__repo-101",
        repo: "test-org/repo",
        problem_statement: "Fix math add function to handle negative numbers correctly",
      },
    ];

    fs.writeFileSync(jsonPath, JSON.stringify(sampleInstances));
    fs.writeFileSync(
      jsonlPath,
      JSON.stringify(sampleInstances[0]) + "\n" + JSON.stringify({ instance_id: "test-org__repo-102", problem_statement: "Fix typo" }) + "\n"
    );

    const loadedJson = BenchmarkEvaluator.loadDataset(jsonPath);
    assert.strictEqual(loadedJson.length, 1);
    assert.strictEqual(loadedJson[0].instance_id, "test-org__repo-101");

    const loadedJsonl = BenchmarkEvaluator.loadDataset(jsonlPath);
    assert.strictEqual(loadedJsonl.length, 2);
    assert.strictEqual(loadedJsonl[1].instance_id, "test-org__repo-102");
  });

  test("F-02 & CAND-001: Evaluator binds validation receipts directly to candidate identity", async () => {
    const evaluator = new BenchmarkEvaluator(repoRoot);
    const tracker = new CandidateTracker();

    // Verify candidate identity computation directly in candidate worktree
    const candidateIdentity = tracker.computeCandidateIdentitySync(repoRoot);
    assert.strictEqual(typeof candidateIdentity.candidateId, "string");
    assert.strictEqual(candidateIdentity.candidateId.length, 64);

    const receipt = tracker.recordValidationReceipt({
      candidateId: candidateIdentity.candidateId,
      verifierCommand: "npm test",
      exitCode: 0,
      stdoutHash: "sample-hash",
      status: "PASSED",
      evaluatorBinding: {
        evaluatorId: "swe-bench",
        evaluatorType: "BenchmarkEvaluator",
        instanceId: "test-org__repo-101",
      },
      materialDependencies: [],
    });

    assert.strictEqual(receipt.candidateId, candidateIdentity.candidateId);
    assert.strictEqual(receipt.evaluatorBinding?.evaluatorId, "swe-bench");
    assert.strictEqual(receipt.evaluatorBinding?.instanceId, "test-org__repo-101");

    // Verify that evaluator receipt strictly validates this candidate
    const check = tracker.isCandidateValidForMergeSync(repoRoot, receipt);
    assert.strictEqual(check.valid, true);

    // Verify that modifying the candidate breaks evaluator binding
    const mathFile = path.join(repoRoot, "src", "math.ts");
    const orig = fs.readFileSync(mathFile, "utf-8");
    try {
      fs.writeFileSync(mathFile, orig + "\n// modification after eval\n");
      const postModCheck = tracker.isCandidateValidForMergeSync(repoRoot, receipt);
      assert.strictEqual(postModCheck.valid, false, "Candidate mutation must invalidate prior evaluator receipt");
    } finally {
      fs.writeFileSync(mathFile, orig);
    }
  });

  test("evaluator does not issue a passed receipt when candidate identity is unresolved", () => {
    const tracker = new CandidateTracker();
    const unresolvedReceipt = recordEvaluationReceiptIfIdentified(
      tracker,
      undefined,
      true,
      "npm test",
      "all tests passed",
      "synthetic-unresolved-candidate",
    );

    assert.strictEqual(unresolvedReceipt, undefined);
    assert.strictEqual(tracker.getActiveReceipt("UNRESOLVED_CANDIDATE"), null);
  });

  test("Evaluator scorecard renders summary metrics", () => {
    const scorecard = BenchmarkEvaluator.renderScorecard({
      benchmarkName: "SWE-bench-Lite",
      timestamp: "2026-10-01T12:00:00Z",
      totalInstances: 2,
      resolvedCount: 1,
      unresolvedCount: 1,
      errorCount: 0,
      passRatePercentage: 50.0,
      totalTokensConsumed: 12500,
      avgDurationSeconds: 15.2,
      results: [
        {
          instanceId: "inst-1",
          repo: "org/repo1",
          resolved: true,
          status: "RESOLVED",
          durationMs: 15000,
          tokensConsumed: { prompt: 5000, completion: 2000, total: 7000 },
          stepsTaken: 5,
        },
        {
          instanceId: "inst-2",
          repo: "org/repo2",
          resolved: false,
          status: "UNRESOLVED",
          durationMs: 15400,
          tokensConsumed: { prompt: 4000, completion: 1500, total: 5500 },
          stepsTaken: 6,
          candidateIdentityIssue: "Candidate identity exceeded a safety limit. Review the workspace size or file count, then retry; no validation receipt was recorded.",
        },
      ],
    });

    assert.match(scorecard, /# 🏆 SWE-bench-Lite Evaluation Scorecard/);
    assert.match(scorecard, /Pass Rate @ 1.*50%/);
    assert.match(scorecard, /inst-1/);
    assert.match(scorecard, /inst-2/);
    assert.match(scorecard, /Candidate identity exceeded a safety limit/);
    assert.match(scorecard, /no validation receipt was recorded/);
  });
});

for (const scenario of ["non-Git", "blocked", "foreign", "missing", "invalid config", "init throws", "interrupted", "shutdown throws", "cleanup fails", "moved branch", "older", "omitted"]) {
  test("DR18 isolated evaluation: " + scenario, async t => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "isolated-eval-")));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    const original = path.join(repo, "file");
    fs.writeFileSync(original, "old\n");
    let older = "";
    if (scenario !== "non-Git") {
      git("init", "-q", "-b", "main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "test@example.invalid");
      git("add", "file");
      git("commit", "-qm", "old");
      older = git("rev-parse", "HEAD").trim();
      git("branch", "moving", older);
      fs.writeFileSync(original, "new\n");
      git("commit", "-qam", "new");
      fs.writeFileSync(original, "operator\n");
      git("add", "file");
      fs.appendFileSync(original, "unstaged\n");
    }
    fs.writeFileSync(path.join(repo, "loose"), "untouched");
    if (scenario === "blocked") {
      fs.mkdirSync(path.join(repo, ".nexus"));
      fs.writeFileSync(path.join(repo, ".nexus", "worktrees"), "occupied");
    }
    if (scenario === "foreign") {
      const manager = new WorktreeManager(repo);
      const foreign = manager.createWorktree("preexisting");
      fs.writeFileSync(path.join(foreign.worktreePath, "foreign"), "preserve");
      t.mock.method(WorktreeManager.prototype, "createWorktree", () => foreign);
    }
    const inventory = () => ({
      foreign: scenario === "foreign" ? fs.readFileSync(path.join(new WorktreeManager(repo).getWorktreesBaseDir(), "preexisting", "foreign"), "utf8") : null,
      file: fs.readFileSync(original, "utf8"),
      loose: fs.readFileSync(path.join(repo, "loose"), "utf8"),
      marker: fs.existsSync(path.join(repo, "marker")),
      ...(scenario === "non-Git" ? {} : {
        head: git("rev-parse", "HEAD"), index: git("ls-files", "--stage"),
        worktrees: git("worktree", "list", "--porcelain"), branches: git("branch", "--format=%(refname)"),
      }),
    });
    const before = inventory();
    let dispatched = 0;
    let observed = "";
    const shutdown = AutonomousAgent.prototype.shutdown;
    t.mock.method(AutonomousAgent.prototype, "run", async function (this: AutonomousAgent) {
      dispatched++;
      const cwd = this.getConfig().workspace;
      observed = fs.readFileSync(path.join(cwd, "file"), "utf8");
      fs.writeFileSync(path.join(cwd, "marker"), "ran");
      fs.writeFileSync(path.join(cwd, "file"), "changed\n");
      if (scenario === "moved branch") git("branch", "-f", "moving", "HEAD");
      return { execution: scenario === "interrupted" ? "INTERRUPTED" : "COMPLETED" };
    });
    if (scenario === "shutdown throws") t.mock.method(AutonomousAgent.prototype, "shutdown", function (this: AutonomousAgent) {
      shutdown.call(this);
      throw new Error("shutdown failed");
    });
    if (scenario === "cleanup fails") {
      const discard = WorktreeManager.prototype.discardWorktree;
      t.mock.method(WorktreeManager.prototype, "discardWorktree", function (this: WorktreeManager, id: string) {
        discard.call(this, id);
        return { success: false, error: "cleanup failed" };
      });
    }
    const instance = {
      instance_id: "sample", repo: "fixture", problem_statement: "edit",
      base_commit: scenario === "missing" ? "missing" : scenario === "moved branch" ? "moving" :
        scenario === "omitted" ? undefined : older || "HEAD",
    };
    const config = buildConfig({ workspace: repo, model: "fixture", endpoint: "http://127.0.0.1:1/v1" });
    if (scenario === "invalid config") config.maxSteps = 0;
    if (scenario === "init throws") Object.defineProperty(config, "model", { enumerable: true, get() { throw new Error("initialization failed"); } });
    const evaluator = new BenchmarkEvaluator(repo);
    const allowed = ["older", "omitted", "moved branch"].includes(scenario);
    const dispatch = allowed || ["interrupted", "shutdown throws", "cleanup fails"].includes(scenario);
    for (let i = 0; i < (scenario === "blocked" ? 2 : 1); i++) {
      const result = await evaluator.evaluateInstance(instance, config);
      assert.equal(dispatched, Number(dispatch));
      if (dispatch) assert.equal(observed, scenario === "omitted" ? "new\n" : "old\n");
      if (allowed) {
        assert.notEqual(result.status, "ERROR", result.error);
        assert.ok(result.patchDiff?.includes(scenario === "omitted" ? "-new" : "-old"));
      } else {
        assert.equal(result.status, "ERROR");
        assert.equal(result.resolved, false);
        assert.equal(result.validationReceipt, undefined);
        assert.ok(result.error);
      }
      assert.deepEqual(inventory(), before);
    }
  });
}

for (const scenario of ["no verifier", "no changes", "empty", "skipped", "timeout", "failed", "missing identity",
  "malformed patch", "stale patch", "wrong test", "valid patch", "real sandbox"]) {
  // The unit tier has no bubblewrap. The shard suite still runs this case on Linux.
  // Modified-workspace candidate identity requires Linux /proc/self/fd descriptor traversal.
  const requiresLinux = scenario === "valid patch" || scenario === "real sandbox";
  test("DR19 benchmark evidence: " + scenario, { skip: (requiresLinux && process.platform !== "linux") || (scenario === "real sandbox" && process.env.NEXUS_TEST_TIER === "unit") }, async t => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "benchmark-")));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    fs.writeFileSync(path.join(repo, "answer.cjs"), "module.exports = 0;\n");
    if (scenario !== "no verifier") {
      fs.writeFileSync(path.join(repo, "Makefile"), "test:\n\tenv -u NODE_TEST_CONTEXT node --test --test-reporter=tap answer.test.cjs\n");
    }
    const spec = path.join(repo, "answer.test.cjs");
    fs.writeFileSync(spec, "// base\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    fs.appendFileSync(spec, "require('node:test')('answer', () => require('node:assert').equal(require('./answer.cjs'), 42));\n");
    const patch = git("diff", "--", "answer.test.cjs");
    git("restore", "--", "answer.test.cjs");
    let calls = 0;
    let tracker: CandidateTracker | undefined;
    t.mock.method(AutonomousAgent.prototype, "run", async function (this: AutonomousAgent) {
      const cwd = this.getConfig().workspace;
      if (scenario !== "no changes") fs.writeFileSync(path.join(cwd, "answer.cjs"), "module.exports = 42;\n");
      tracker = this.candidateTracker;
      if (scenario === "missing identity") t.mock.method(tracker!, "computeCandidateIdentitySync", () => { throw new Error("missing"); });
      if (scenario !== "real sandbox") t.mock.method(this.getBridge(), "executeTool", async () => {
        calls++;
        const empty = scenario === "empty";
        const skip = scenario === "skipped";
        const name = scenario === "wrong test" ? "another" : "answer";
        const stdout = (empty ? "" : "ok 1 - " + name + (skip ? " # SKIP" : "") + "\n") +
          "# tests " + Number(!empty) + "\n# suites 0\n# pass " + Number(!empty && !skip) +
          "\n# fail 0\n# cancelled 0\n# skipped " + Number(skip) + "\n# todo 0\n";
        return { success: true, output: JSON.stringify({ exit_code: scenario === "failed" ? 1 : 0, timed_out: scenario === "timeout", stdout }) };
      });
      return { execution: "COMPLETED" };
    });
    const invalid = scenario === "malformed patch" || scenario === "stale patch";
    const valid = scenario === "valid patch" || scenario === "real sandbox";
    const withPatch = invalid || valid || scenario === "wrong test";
    const config = buildConfig({ workspace: repo, model: "fixture", endpoint: "http://127.0.0.1:1/v1", sandbox: "auto" });
    const summary = await new BenchmarkEvaluator(repo).runBenchmark([{
      instance_id: "sample", repo: "fixture", problem_statement: "edit",
      test_patch: scenario === "malformed patch" ? "invalid patch" : scenario === "stale patch" ?
        patch.replace(" // base", " // stale") : withPatch ? patch : undefined,
      fail_to_pass: withPatch ? '["answer"]' : undefined,
    }], config);
    const [row] = summary.results;
    assert.equal(summary.resolvedCount, Number(valid), row.error ?? row.testOutput);
    assert.equal(summary.errorCount, Number(invalid), row.error);
    assert.equal(summary.unresolvedCount, Number(!valid && !invalid));
    assert.equal(row.resolved, valid);
    assert.equal(Boolean(row.validationReceipt), valid);
    assert.ok(tracker);
    assert.equal(Boolean(tracker.getActiveReceipt()), valid);
    if (valid) {
      assert.equal(tracker.getActiveReceipt()?.receiptId, row.validationReceipt?.receiptId);
      assert.match(row.patchDiff!, /answer\.cjs/);
      assert.doesNotMatch(row.patchDiff!, /answer\.test\.cjs/);
    }
    if (invalid || scenario === "no verifier") assert.equal(calls, 0);
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(fs.readFileSync(spec, "utf8"), "// base\n");
  });
}

for (const scenario of ["older", "omitted", "untracked", "no-op", "unavailable"]) {
  test("DR20 candidate replay: " + scenario, async t => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "candidate-")));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "Fixture");
    git(repo, "config", "user.email", "fixture@example.invalid");
    for (const name of ["old", "delete", "edit", "commit"]) fs.writeFileSync(path.join(repo, name), name + "\n");
    fs.writeFileSync(path.join(repo, ".gitignore"), "*.local\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");
    const base = git(repo, "rev-parse", "HEAD").trim();
    if (scenario === "older") {
      fs.writeFileSync(path.join(repo, "later"), "later");
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "later");
    }
    let expected = git(repo, "rev-parse", base + "^{tree}");
    t.mock.method(AutonomousAgent.prototype, "run", async function (this: AutonomousAgent) {
      const cwd = this.getConfig().workspace;
      const write = (name: string, content: string | Buffer) => fs.writeFileSync(path.join(cwd, name), content);
      fs.mkdirSync(path.join(cwd, ".nexus"), { recursive: true });
      write(".nexus/runtime", "private");
      write("ignored.local", "cache");
      if (scenario === "unavailable") {
        fs.writeFileSync(git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index").trim(), "broken");
      } else if (scenario !== "no-op") {
        if (scenario !== "untracked") {
          write("commit", "committed\n");
          git(cwd, "commit", "-qm", "candidate", "--", "commit");
          git(cwd, "mv", "old", "new name");
          write("forced.local", "intended");
          git(cwd, "add", "-f", "forced.local");
          fs.unlinkSync(path.join(cwd, "delete"));
          write("edit", "final\n");
        }
        write("added.bin", Buffer.from([0, 255, 1]));
        const index = path.join(repo, "expected-index");
        fs.copyFileSync(git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index").trim(), index);
        const env = { ...process.env, GIT_INDEX_FILE: index };
        execFileSync("git", ["add", "-A", "--", "added.bin", ...(scenario === "untracked" ? [] : ["edit", "delete"])], { cwd, env });
        expected = execFileSync("git", ["write-tree"], { cwd, env, encoding: "utf8" });
        fs.unlinkSync(index);
      }
      return { execution: "COMPLETED" };
    });
    const summary = await new BenchmarkEvaluator(repo).runBenchmark([{
      instance_id: "candidate", repo: "fixture", problem_statement: "edit",
      base_commit: scenario === "older" ? base : undefined,
    }], buildConfig({ workspace: repo, model: "fixture", endpoint: "http://127.0.0.1:1/v1" }));
    const [row] = summary.results;
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.equal(row.validationReceipt, undefined);
    if (scenario === "unavailable") {
      assert.match(row.error ?? "", /candidate patch/i);
      return;
    }
    assert.equal(row.error, undefined);
    const patch = row.patchDiff!;
    assert.doesNotMatch(patch, /\.nexus|ignored\.local/);
    if (scenario === "no-op") return assert.equal(patch, "");
    git(repo, "read-tree", base);
    execFileSync("git", ["apply", "--cached", "-"], { cwd: repo, input: patch });
    assert.equal(git(repo, "write-tree"), expected);
  });
}

test("evaluation never runs Git settings the agent planted in its worktree", async t => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "planted-")));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@example.invalid");
  git(repo, "config", "extensions.worktreeConfig", "true"); // as `git sparse-checkout` leaves it
  fs.writeFileSync(path.join(repo, "file"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const marker = path.join(repo, "escaped");
  t.mock.method(AutonomousAgent.prototype, "run", async function (this: AutonomousAgent) {
    const cwd = this.getConfig().workspace;
    const common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const planted = path.join(cwd, "planted");
    // Same branch, root and common directory as the real one, plus a configuration file of the agent's own.
    fs.cpSync(git(cwd, "rev-parse", "--absolute-git-dir"), planted, { recursive: true });
    fs.writeFileSync(path.join(planted, "commondir"), common + "\n");
    fs.writeFileSync(path.join(planted, "config.worktree"), `[core]\n\tfsmonitor = "touch '${marker}'; false"\n`);
    fs.writeFileSync(path.join(cwd, ".git"), "gitdir: planted\n");
    fs.writeFileSync(path.join(cwd, "file"), "changed\n");
    return { execution: "COMPLETED" };
  });
  const summary = await new BenchmarkEvaluator(repo).runBenchmark([{
    instance_id: "planted", repo: "fixture", problem_statement: "edit",
  }], buildConfig({ workspace: repo, model: "fixture", endpoint: "http://127.0.0.1:1/v1" }));
  assert.equal(fs.existsSync(marker), false, "the planted program must not run on the host");
  assert.equal(summary.results[0].status, "ERROR");
  assert.match(summary.results[0].error ?? "", /repository inside the worktree itself/);
});

for (const [scenario, configured, env, expected] of [
  ["default", undefined, undefined, 300], ["configured", 45, undefined, 45], ["environment", undefined, "90", 90],
] as const) {
  test("DR19 verifier timeout: " + scenario, async t => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "benchmark-timeout-")));
    const priorEnv = process.env.NEXUS_VERIFIER_TIMEOUT_SECS;
    t.after(() => {
      if (priorEnv === undefined) delete process.env.NEXUS_VERIFIER_TIMEOUT_SECS; else process.env.NEXUS_VERIFIER_TIMEOUT_SECS = priorEnv;
      fs.rmSync(repo, { recursive: true, force: true });
    });
    if (env === undefined) delete process.env.NEXUS_VERIFIER_TIMEOUT_SECS; else process.env.NEXUS_VERIFIER_TIMEOUT_SECS = env;
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    fs.writeFileSync(path.join(repo, "Makefile"), "test:\n\ttrue\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const seen: Record<string, unknown>[] = [];
    t.mock.method(AutonomousAgent.prototype, "run", async function (this: AutonomousAgent) {
      t.mock.method(this.getBridge(), "executeTool", async (_name: string, args: Record<string, unknown>) => {
        seen.push(args);
        return { success: true, output: JSON.stringify({ exit_code: 0, stdout: "ok 1 - answer\n# tests 1\n# pass 1\n# fail 0\n" }) };
      });
      return { execution: "COMPLETED" };
    });
    const config = buildConfig({ workspace: repo, model: "fixture", endpoint: "http://127.0.0.1:1/v1", sandbox: "auto" });
    if (configured !== undefined) config.verifierTimeoutSecs = configured;
    await new BenchmarkEvaluator(repo).runBenchmark([{ instance_id: "sample", repo: "fixture", problem_statement: "edit" }], config);
    assert.deepEqual(seen.map(args => args.timeout_secs), [expected]);
  });
}

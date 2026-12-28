import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  OperationGit,
  ensureIntegrationWorktree,
  gitSlug,
  newOperationGitState,
  planOperationGit,
} from "../src/core/operation_git.js";
import { usableSandboxEngine } from "../src/core/verify.js";
import { OperationRunner, type WorkUnitExecutor } from "../src/core/operation_runner.js";
import { newOperation, type DurableOperationState, type QualityCheckRun, type UnitRunResult, type WorkUnit } from "../src/core/operation.js";
import { ResourceRegistry, type ResourceDescriptor } from "../src/core/resources.js";
import { ConvergenceScheduler } from "../src/core/scheduler.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function repo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-gitop-"));
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "t@t.invalid"]);
  git(root, ["config", "user.name", "t"]);
  fs.writeFileSync(path.join(root, "file.txt"), "base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "base"]);
  return root;
}

function plan(workspace: string, id = "op-test") {
  return planOperationGit(workspace, id);
}

function resource(): ResourceDescriptor {
  return {
    id: "primary",
    provider: "http://127.0.0.1:9",
    endpoint: "http://127.0.0.1:9/v1",
    model: "m",
    capabilities: ["tools"],
    rank: 0,
  };
}

const CANDIDATE_CHECK = "git show --check --oneline HEAD";

function assuranceExecutor(delegate: WorkUnitExecutor): WorkUnitExecutor {
  return {
    integrationPolicy: () => ({ verificationCommands: [CANDIDATE_CHECK] }),
    async run(current, selected, ctx) {
      const reviewRole = current.role === "quality_ai_slop" ? "ai_slop"
        : current.role === "quality_security" ? "security"
          : current.role === "quality_code" ? "code" : undefined;
      const binding = ctx.qualityReviewBinding;
      if (reviewRole && binding) {
        const evidence = [{ path: binding.changedPaths?.[0] ?? "file.txt", lineStart: 1, lineEnd: 1, kind: "diff" }];
        const common = {
          role: reviewRole, promptVersion: "1", changeId: binding.changeId,
          baseRevision: binding.baseRevision, candidateRevision: binding.candidateRevision,
          contextDigest: binding.bindingSha256, reviewStatus: "COMPLETE", findings: [], limitations: [],
        };
        const report = reviewRole === "ai_slop" ? {
          ...common, rating: "Low", slopConcern: false,
          topReasons: [{ reason: "No concern supported by the candidate.", evidence }, { reason: "No second concern supported.", evidence }],
        } : reviewRole === "security" ? { ...common, securityConcern: false } : {
          ...common, defectFound: false,
          navigation: { changedSymbols: [], callersInspected: [], calleesInspected: [], constraintsAndTestsInspected: [], untracedAreas: [] },
        };
        return { kind: "completed", summary: JSON.stringify(report), outcome: "REVIEW_SUBMITTED" };
      }
      return delegate.run(current, selected, ctx);
    },
  };
}

function unit(id: string, overrides: Partial<WorkUnit> = {}): WorkUnit {
  return {
    id,
    title: id,
    prompt: id,
    dependsOn: [],
    requires: {},
    status: "RUNNABLE",
    reroutes: [],
    runs: 0,
    unknownResumes: 0,
    modelsUsed: [],
    ...overrides,
  };
}

function completed(overrides: Partial<Extract<UnitRunResult, { kind: "completed" }>> = {}): Extract<UnitRunResult, { kind: "completed" }> {
  return { kind: "completed", summary: "done", outcome: "VERIFIED", ...overrides };
}

test("plans and creates the integration worktree idempotently, and refuses a non-Git workspace", () => {
  const root = repo();
  const p = plan(root);
  assert.equal(p.repoRoot, fs.realpathSync(root));
  assert.equal(p.baseCommit, git(root, ["rev-parse", "HEAD"]));
  assert.equal(p.integrationBranch, `nexus/op-${gitSlug("op-test")}/integration`);
  assert.equal(fs.existsSync(p.integrationWorktree), false);

  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  assert.equal(fs.existsSync(p.integrationWorktree), true);
  assert.equal(git(p.integrationWorktree, ["rev-parse", "--abbrev-ref", "HEAD"]), p.integrationBranch);
  assert.equal(git(root, ["rev-parse", "HEAD"]), p.baseCommit, "the operator checkout must not move");

  // Recovery reuses the existing pair instead of failing or creating a second branch.
  ensureIntegrationWorktree(p, state);
  assert.equal(git(p.integrationWorktree, ["rev-parse", "HEAD"]), p.baseCommit);

  const notGit = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-notgit-"));
  assert.throws(() => planOperationGit(notGit, "op"), /needs a Git repository/);
});

test("a unit runs on its own worktree and its changes integrate into the operation branch", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);

  const prep = ops.prepareUnit(unit("u1"));
  assert.equal(prep.reused, false);
  assert.notEqual(prep.workspace, root);
  assert.equal(fs.existsSync(prep.workspace), true);
  assert.equal(git(prep.workspace, ["rev-parse", "--abbrev-ref", "HEAD"]), prep.branch);

  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  const integrated = await ops.integrate(unit("u1"), completed());
  assert.equal(integrated.kind, "integrated");
  if (integrated.kind === "integrated") {
    assert.deepEqual(integrated.receipt.files, ["u1.txt"]);
    assert.equal(integrated.receipt.verification, "NOT_RUN");
    assert.equal(fs.readFileSync(path.join(p.integrationWorktree, "u1.txt"), "utf8"), "one\n");
  }
  assert.equal(fs.readFileSync(path.join(root, "file.txt"), "utf8"), "base\n", "the operator checkout is untouched");
  assert.equal(fs.existsSync(path.join(root, "u1.txt")), false);

  ops.disposeUnit("u1");
  assert.equal(fs.existsSync(prep.workspace), false);
  assert.equal(git(root, ["rev-parse", "--verify", `refs/heads/${prep.branch}`]).length > 0, true, "the unit branch is kept");

  const again = await ops.integrate(unit("u1"), completed());
  assert.equal(again.kind, "nothing");
  if (again.kind === "nothing") assert.equal(again.receipt.verification, "ALREADY_INTEGRATED");
});

test("freezes a unit candidate to an exact commit, trees, paths and binary patch digest", async () => {
  const root = repo();
  const ownerHead = git(root, ["rev-parse", "HEAD"]);
  const p = plan(root, "freeze-test");
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u-freeze"));

  fs.writeFileSync(path.join(prep.workspace, "delete.txt"), "delete me\n");
  git(prep.workspace, ["add", "delete.txt"]);
  git(prep.workspace, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", "seed deletion"]);
  const beforeCandidate = git(prep.workspace, ["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(prep.workspace, "file.txt"), "staged replacement\n");
  git(prep.workspace, ["add", "file.txt"]);
  fs.writeFileSync(path.join(prep.workspace, "new.txt"), "untracked addition\n");
  fs.rmSync(path.join(prep.workspace, "delete.txt"));

  const frozen = ops.freezeCandidate("u-freeze");
  assert.equal(frozen.unitId, "u-freeze");
  assert.equal(frozen.baseRevision, beforeCandidate);
  assert.equal(frozen.candidateRevision, git(prep.workspace, ["rev-parse", "HEAD"]));
  assert.equal(frozen.baseTree, git(prep.workspace, ["rev-parse", `${frozen.baseRevision}^{tree}`]));
  assert.equal(frozen.candidateTree, git(prep.workspace, ["rev-parse", `${frozen.candidateRevision}^{tree}`]));
  assert.deepEqual(frozen.changedPaths, ["delete.txt", "file.txt", "new.txt"]);
  const expectedPatch = execFileSync("git", ["diff", "--binary", "--no-ext-diff", "--no-textconv", frozen.baseRevision, frozen.candidateRevision], {
    cwd: prep.workspace,
    encoding: "buffer",
  });
  assert.equal(frozen.patchSha256, createHash("sha256").update(expectedPatch).digest("hex"));
  assert.equal(git(prep.workspace, ["status", "--porcelain"]), "", "freezing commits all tracked and untracked candidate edits");
  assert.equal(git(root, ["rev-parse", "HEAD"]), ownerHead, "the owner checkout remains untouched");

  const reviewDiff = ops.qualityReviewDiff("u-freeze", frozen);
  assert.equal(reviewDiff.patchSha256, frozen.patchSha256);
  assert.deepEqual(reviewDiff.changedPaths, frozen.changedPaths);
  assert.equal(reviewDiff.omitted + reviewDiff.omittedNew + reviewDiff.omittedNested, 0);
  assert.match(reviewDiff.text, /staged replacement/);
  assert.match(reviewDiff.text, /untracked addition/);

  const integrated = await ops.integrate(unit("u-freeze"), completed());
  assert.equal(integrated.kind, "integrated");
  if (integrated.kind === "integrated") assert.equal(integrated.receipt.commit, frozen.candidateRevision);
});

test("candidate freezing re-reads same-size changes despite a fresh private-index timestamp", () => {
  const root = repo();
  fs.writeFileSync(path.join(root, "stale.txt"), "old\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "add tracked snapshot fixture"]);
  const state = isolatedState([{ id: "u-racy" }], root);
  const ops = new OperationGit(plan(root, state.id), state.git!);
  const prepared = ops.prepareUnit(unit("u-racy"));
  git(root, ["config", "core.trustctime", "false"]);

  const stalePath = path.join(prepared.workspace, "stale.txt");
  const cachedTime = new Date(Date.now() - 10_000);
  fs.utimesSync(stalePath, cachedTime, cachedTime);
  git(prepared.workspace, ["update-index", "--refresh", "--", "stale.txt"]);
  fs.writeFileSync(stalePath, "new\n");
  fs.utimesSync(stalePath, cachedTime, cachedTime);
  fs.writeFileSync(path.join(prepared.workspace, "file.txt"), "changed\n");
  assert.equal(git(prepared.workspace, ["status", "--porcelain"]), "M file.txt", "the ordinary dirty path enters candidate snapshotting while stale.txt keeps its cached stat");

  const candidate = ops.freezeCandidate("u-racy");
  assert.equal(git(prepared.workspace, ["show", `${candidate.candidateRevision}:stale.txt`]), "new", "candidate snapshot must include content hidden by stale stat data");
  assert.equal(git(prepared.workspace, ["status", "--porcelain"]), "", "the frozen candidate leaves no uncommitted work behind");
});

test("candidate verification runs in a disposable checkout of the frozen candidate before integration", async () => {
  const root = repo();
  const p = plan(root, "candidate-check");
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prepared = ops.prepareUnit(unit("u-check"));
  fs.writeFileSync(path.join(prepared.workspace, "checked.txt"), "candidate\n");
  const candidate = ops.freezeCandidate("u-check");
  const definition = { id: "candidate-file", purpose: "candidate is present", command: "test -f checked.txt", requirement: "required" as const, cwd: ".", timeoutMs: 10_000 };
  const startedAt = new Date().toISOString();
  const pending: QualityCheckRun = {
    runId: "7f79a1d2-0a39-4d3c-9b02-71b6dbb10db8", checkId: definition.id, required: true, applicability: "APPLICABLE",
    command: definition.command, workingDirectory: definition.cwd, configurationSha256: "a".repeat(64),
    tool: "nexus-verifier-shell", toolVersion: process.version, startedAt, outcome: "PENDING",
  };
  const result = await ops.runFrozenCandidateCheck(pending, candidate, definition);
  assert.equal(result.outcome, "PASSED");
  assert.equal(result.exitCode, 0);
  assert.equal(result.outputSha256?.length, 64);
  assert.equal(git(p.integrationWorktree, ["rev-parse", "HEAD"]), p.baseCommit, "candidate check must precede integration");
  assert.equal(fs.existsSync(path.join(p.baseDir, "quality-checks", pending.runId)), false, "temporary check worktree must be removed");
  assert.equal(fs.existsSync(path.join(prepared.workspace, "checked.txt")), true, "the agent-owned candidate checkout is not used as the verifier workspace");
});

for (const sandbox of [undefined, "bwrap"] as const) {
  test(`a candidate check never runs Git settings its own command planted (${sandbox ?? "no sandbox"})`, { skip: sandbox !== undefined && usableSandboxEngine(sandbox) === undefined }, async () => {
    const root = repo();
    const p = plan(root, `candidate-check-planted-${sandbox ?? "none"}`);
    const state = newOperationGitState(p);
    ensureIntegrationWorktree(p, state);
    const ops = new OperationGit(p, state, { sandbox });
    const prepared = ops.prepareUnit(unit("u-planted"));
    // The check command points the check worktree at a repository of its own whose configuration names a program.
    fs.writeFileSync(path.join(prepared.workspace, "check.sh"), [
      "set -e",
      "git init -q planted",
      "git --git-dir=planted/.git --work-tree=. add file.txt", // Git asks the program only when there is an index
      `git -C planted config core.fsmonitor 'touch "${path.join(root, "escaped")}"; false'`,
      "printf 'gitdir: planted/.git\\n' > .git",
    ].join("\n") + "\n");
    const candidate = ops.freezeCandidate("u-planted");
    const definition = { id: "planted", purpose: "plants a repository", command: "sh check.sh", requirement: "required" as const, cwd: ".", timeoutMs: 10_000 };
    const pending: QualityCheckRun = {
      runId: "3d1f0f5e-6b0c-4f39-9d58-0f1f7f6f2f11", checkId: definition.id, required: true, applicability: "APPLICABLE",
      command: definition.command, workingDirectory: definition.cwd, configurationSha256: "a".repeat(64),
      tool: "nexus-verifier-shell", toolVersion: process.version, startedAt: new Date().toISOString(), outcome: "PENDING",
    };
    const result = await ops.runFrozenCandidateCheck(pending, candidate, definition);
    assert.equal(fs.existsSync(path.join(root, "escaped")), false, "the planted program must not run on the host");
    assert.equal(result.outcome, "ERROR");
    // In the sandbox the pointer is read-only, so only the planted repository beside it is left to refuse.
    assert.match(result.failureReason ?? "", sandbox ? /planted is a repository nested inside the linked worktree/ : /changed ownership during verification; inspect it before cleanup/);
  });
}

test("a test verifier that exits successfully without executing tests is not a passing candidate check", async () => {
  const root = repo();
  const p = plan(root, "empty-test-verifier");
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prepared = ops.prepareUnit(unit("u-empty-tests"));
  fs.writeFileSync(path.join(prepared.workspace, "checked.txt"), "candidate\n");
  const candidate = ops.freezeCandidate("u-empty-tests");
  const definition = { id: "operator-test-verifier", purpose: "Run the operator test verifier", command: "node --test", requirement: "required" as const, cwd: ".", timeoutMs: 10_000 };
  const pending: QualityCheckRun = {
    runId: "a5f856ef-5a0d-4e96-a522-d677e62e5052", checkId: definition.id, required: true, applicability: "APPLICABLE",
    command: definition.command, workingDirectory: definition.cwd, configurationSha256: "a".repeat(64),
    tool: "nexus-verifier-shell", toolVersion: process.version, startedAt: new Date().toISOString(), outcome: "PENDING",
  };

  const result = await ops.runFrozenCandidateCheck(pending, candidate, definition);

  assert.equal(result.outcome, "FAILED");
  assert.match(result.failureReason ?? "", /did not establish that any tests executed/);
});

test("integration refuses a candidate that changed after its frozen review identity", async () => {
  const root = repo();
  const p = plan(root, "stale-freeze-test");
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u-stale"));
  fs.writeFileSync(path.join(prep.workspace, "reviewed.txt"), "reviewed content\n");
  const frozen = ops.freezeCandidate("u-stale");
  const integrationTip = ops.currentTip();

  fs.writeFileSync(path.join(prep.workspace, "after-review.txt"), "late unreviewed content\n");
  const refused = await ops.integrate(unit("u-stale"), completed(), { frozenCandidate: frozen });
  assert.equal(refused.kind, "failed");
  if (refused.kind === "failed") assert.match(refused.reason, /candidate changed after its quality evidence was frozen/);
  assert.equal(ops.currentTip(), integrationTip, "stale evidence cannot move the integration branch");
  assert.equal(fs.readFileSync(path.join(prep.workspace, "after-review.txt"), "utf8"), "late unreviewed content\n", "new work is retained for another review");

  const retried = await ops.integrate(unit("u-stale"), completed());
  assert.equal(retried.kind, "integrated");
  if (retried.kind === "integrated") assert.ok(retried.receipt.commit !== frozen.candidateRevision);
});

test("candidate freezing refuses worktree clean filters without executing them or losing work", () => {
  const root = repo();
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-filter-marker-"));
  const marker = path.join(markerDir, "filter-ran");
  const p = plan(root, "filter-freeze-test");
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u-filter"));
  fs.writeFileSync(path.join(prep.workspace, ".gitattributes"), "*.txt filter=hostile\n");
  fs.writeFileSync(path.join(prep.workspace, "hostile.txt"), "candidate bytes\n");
  git(prep.workspace, ["config", "filter.hostile.clean", "sh -c 'touch " + marker + "; cat'"]);

  assert.throws(() => ops.freezeCandidate("u-filter"), /clean\/smudge filter|filter=.*no workaround/i);
  assert.equal(fs.existsSync(marker), false, "candidate freezing must never execute the worktree's clean filter");
  assert.equal(fs.readFileSync(path.join(prep.workspace, "hostile.txt"), "utf8"), "candidate bytes\n", "refusal preserves the worktree content");
  assert.equal(git(prep.workspace, ["rev-parse", "HEAD"]), state.units["u-filter"].baseCommit, "refusal leaves the candidate branch unchanged");
});

test("a unit with no changes integrates as NO_CHANGES without moving the tip", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  ops.prepareUnit(unit("u1"));
  const tip = ops.currentTip();
  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(result.kind, "nothing");
  if (result.kind === "nothing") {
    assert.equal(result.receipt.verification, "NO_CHANGES");
    assert.equal(result.receipt.integratedCommit, tip);
  }
  assert.equal(ops.currentTip(), tip);
});

test("a conflicting merge aborts, keeps both branches, and reports the conflicted files", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);

  // Both units branch from the same tip (a resumed/parked unit has an older branch point).
  const a = ops.prepareUnit(unit("u1"));
  const b = ops.prepareUnit(unit("u2"));
  fs.writeFileSync(path.join(a.workspace, "file.txt"), "from u1\n");
  fs.writeFileSync(path.join(b.workspace, "file.txt"), "from u2\n");

  const first = await ops.integrate(unit("u1"), completed());
  assert.equal(first.kind, "integrated");
  const tipAfterFirst = ops.currentTip();

  const second = await ops.integrate(unit("u2"), completed());
  assert.equal(second.kind, "conflict");
  if (second.kind === "conflict") {
    assert.deepEqual(second.files, ["file.txt"]);
    assert.equal(second.tip, tipAfterFirst);
  }
  assert.equal(ops.currentTip(), tipAfterFirst, "a conflict must not move the integration tip");
  assert.equal(fs.readFileSync(path.join(p.integrationWorktree, "file.txt"), "utf8"), "from u1\n");
  assert.equal(git(p.integrationWorktree, ["status", "--porcelain"]), "", "the merge is aborted, leaving a clean worktree");
  assert.ok(git(root, ["rev-parse", "--verify", "refs/heads/" + b.branch]).length > 0);
});

test("the merged tree is re-verified, and a failure resets the merge", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state, { verifyTimeoutSecs: 30 });
  ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(state.units.u1.worktree, "u1.txt"), "one\n");
  const tip = ops.currentTip();

  const failed = await ops.integrate(
    unit("u1"),
    completed({ verification: { command: "test -f does-not-exist", status: "PASSED", hasExecutedTests: true } }),
  );
  assert.equal(failed.kind, "failed");
  if (failed.kind === "failed") assert.match(failed.reason, /integration verification failed/);
  assert.equal(ops.currentTip(), tip, "a failed integration check resets the merge");

  const passed = await ops.integrate(
    unit("u1"),
    completed({ verification: { command: "test -f u1.txt", status: "PASSED", hasExecutedTests: true } }),
  );
  assert.equal(passed.kind, "integrated");
  if (passed.kind === "integrated") assert.equal(passed.receipt.verification, "PASSED");
});

test("a crash after the merge is recognised instead of merging twice", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  // Commit in the unit worktree and merge by hand, as a crash between merge and persistence would leave it.
  git(prep.workspace, ["add", "-A"]);
  git(prep.workspace, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", "u1"]);
  const commit = git(prep.workspace, ["rev-parse", "HEAD"]);
  git(p.integrationWorktree, ["-c", "user.name=N", "-c", "user.email=n@l", "merge", "--no-ff", "-m", "integrate", prep.branch]);
  const tip = ops.currentTip();

  const result = await ops.integrate(
    unit("u1"),
    completed({ verification: { command: "test -f u1.txt", status: "PASSED", hasExecutedTests: true } }),
  );
  assert.equal(result.kind, "nothing");
  if (result.kind === "nothing") {
    assert.equal(result.receipt.verification, "PASSED_POSTHOC");
    assert.equal(result.receipt.commit, commit);
    assert.equal(result.receipt.integratedCommit, tip);
  }
  assert.equal(ops.currentTip(), tip);
  assert.equal(state.units.u1.integratedCommit, tip);
});

test("restart discards the unit worktree and branch and starts from the current tip", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const first = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(first.workspace, "u1.txt"), "one\n");
  assert.equal((await ops.integrate(unit("u1"), completed())).kind, "integrated");
  fs.writeFileSync(path.join(first.workspace, "scratch.txt"), "discard me\n");

  const restarted = ops.prepareUnit(unit("u1"), { restart: true });
  assert.equal(restarted.reused, false, "a restart recreates the worktree instead of reusing it");
  assert.equal(fs.existsSync(path.join(restarted.workspace, "scratch.txt")), false, "the old working tree is discarded");
  assert.equal(restarted.branch, first.branch, "the branch name is deterministic; it is recreated at the new tip");
  assert.equal(state.units.u1.baseCommit, ops.currentTip());
  assert.equal(git(restarted.workspace, ["rev-parse", "HEAD"]), ops.currentTip());
});

test("a recorded worktree that vanished is reported, not silently recreated", () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  git(root, ["worktree", "remove", "--force", prep.workspace]);
  assert.deepEqual(ops.missingWorktrees(), [{ unitId: "u1", worktree: prep.workspace }]);
});

function isolatedState(units: Array<{ id: string; dependsOn?: string[] }>, workspace: string): DurableOperationState {
  const state = newOperation(
    "op-runner",
    "integrate isolated units",
    units.map((entry) => ({ id: entry.id, title: entry.id, prompt: entry.id, acceptanceCriteria: [`${entry.id} produces its requested observable behavior.`], ...(entry.dependsOn ? { dependsOn: entry.dependsOn } : {}) })),
    [resource()],
    Date.now(),
  );
  const p = plan(workspace, state.id);
  const gitState = newOperationGitState(p);
  gitState.verificationChecks = [{ id: "candidate-whitespace", purpose: "Reject whitespace errors in the frozen candidate", command: CANDIDATE_CHECK, requirement: "required", cwd: ".", timeoutMs: 30_000 }];
  ensureIntegrationWorktree(p, gitState);
  state.git = gitState;
  return state;
}

function clock() {
  return { now: () => Date.now(), random: () => 0.5, sleep: async () => {} };
}

test("the runner isolates units, integrates each completion, and records receipts", async () => {
  const root = repo();
  const state = isolatedState([{ id: "u1" }, { id: "u2", dependsOn: ["u1"] }], root);
  const workspaces: string[] = [];
  const executor: WorkUnitExecutor = {
    async run(unit, _resource, ctx) {
      workspaces.push(ctx.workspace!);
      fs.writeFileSync(path.join(ctx.workspace!, `${unit.id}.txt`), `${unit.id}\n`);
      return completed({ verification: { command: `test -f ${unit.id}.txt`, status: "PASSED", hasExecutedTests: true } });
    },
  };
  const runner = new OperationRunner(state, { executor: assuranceExecutor(executor), clock: clock(), persist: () => {} });
  await runner.run();

  assert.equal(state.status, "COMPLETE", JSON.stringify(state.blocked));
  assert.equal(new Set(workspaces).size, 2, "each unit ran on its own worktree");
  assert.equal(workspaces.every((workspace) => workspace !== root), true);
  assert.deepEqual((state.integrations ?? []).map((receipt) => receipt.unitId), ["u1", "u2"]);
  assert.equal(state.integrations!.every((receipt) => receipt.verification === "PASSED"), true);
  const tree = git(state.git!.integrationWorktree, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n").sort();
  assert.deepEqual(tree, ["file.txt", "u1.txt", "u2.txt"]);
  assert.equal(fs.existsSync(path.join(root, "u1.txt")), false);
  assert.equal(git(root, ["status", "--porcelain"]), "", "the operator checkout stays clean");
});

test("a conflicting unit stops the operation with a MERGE_CONFLICT decision", async () => {
  const root = repo();
  const state = isolatedState([{ id: "u1" }, { id: "u2" }], root);
  // u2's branch already exists from the base tip, as a parked/resumed unit would.
  const ops = new OperationGit(plan(root, state.id), state.git!);
  ops.prepareUnit(unit("u2"));
  fs.writeFileSync(path.join(state.git!.units.u2.worktree, "file.txt"), "u2\n");

  const executor: WorkUnitExecutor = {
    async run(current, _resource, ctx) {
      if (current.id === "u1") fs.writeFileSync(path.join(ctx.workspace!, "file.txt"), "u1\n");
      return completed();
    },
  };
  const runner = new OperationRunner(state, { executor: assuranceExecutor(executor), clock: clock(), persist: () => {} });
  await runner.run();

  assert.equal(state.status, "BLOCKED");
  const blocked = state.units.find((entry) => entry.status === "BLOCKED");
  assert.ok(blocked);
  assert.equal(blocked!.blocked?.decision.cause, "MERGE_CONFLICT");
  assert.match(blocked!.blocked!.decision.question, /conflicts/);
  assert.match(blocked!.blocked!.decision.question, /Merge \S+ into the unit's branch \(\S+\), resolve and commit it there, then retry/);
  assert.deepEqual(blocked!.blocked!.decision.options.map((option) => option.action.kind), ["retry", "revise", "cancel_operation"]);
  assert.equal(git(state.git!.integrationWorktree, ["status", "--porcelain"]), "", "the conflicting merge is aborted");
});

test("a passing verifier that leaves an untracked artifact is rejected and restores the integration worktree", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state, { verifyTimeoutSecs: 30 });

  const a = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(a.workspace, "u1.txt"), "one\n");
  const first = await ops.integrate(
    unit("u1"),
    completed({ verification: { command: "touch generated.txt && test -f u1.txt", status: "PASSED", hasExecutedTests: true } }),
  );
  assert.equal(first.kind, "failed");
  if (first.kind === "failed") assert.match(first.reason, /integration verification changed the integration worktree/);
  assert.equal(state.units.u1.integratedCommit, undefined, "a verifier that changed its input tree cannot be accepted");
  assert.equal(git(p.integrationWorktree, ["status", "--porcelain"]), "", "the failed integration is restored cleanly");
  assert.equal(fs.existsSync(path.join(p.integrationWorktree, "generated.txt")), false);

  const b = ops.prepareUnit(unit("u2"));
  fs.writeFileSync(path.join(b.workspace, "u2.txt"), "two\n");
  const second = await ops.integrate(unit("u2"), completed());
  assert.equal(second.kind, "integrated");
});

function runnableExecutor(
  overrides: { onU1?: (workspace: string) => void; onU2?: (workspace: string) => void } = {},
): { executor: WorkUnitExecutor; runs: string[] } {
  const runs: string[] = [];
  const executor: WorkUnitExecutor = {
    async run(current, _resource, ctx) {
      runs.push(current.id);
      const handler = current.id === "u1" ? overrides.onU1 : current.id === "u2" ? overrides.onU2 : undefined;
      if (handler) handler(ctx.workspace!);
      else fs.writeFileSync(path.join(ctx.workspace!, `${current.id}.txt`), `${current.id}\n`);
      return completed();
    },
  };
  return { executor, runs };
}

test("a blocked unit keeps its worktree, and resolving the conflict runs it there and completes", async () => {
  const root = repo();
  const state = isolatedState([{ id: "u1" }, { id: "u2" }], root);
  const ops = new OperationGit(plan(root, state.id), state.git!);
  ops.prepareUnit(unit("u2"));
  fs.writeFileSync(path.join(state.git!.units.u2.worktree, "file.txt"), "u2\n");

  const first = runnableExecutor({
    onU1: (workspace) => fs.writeFileSync(path.join(workspace, "file.txt"), "u1\n"),
    onU2: (workspace) => fs.writeFileSync(path.join(workspace, "file.txt"), "u2\n"),
  });
  const runner = new OperationRunner(state, { executor: assuranceExecutor(first.executor), clock: clock(), persist: () => {} });
  await runner.run();

  assert.equal(state.status, "BLOCKED");
  const blocked = state.units.find((entry) => entry.status === "BLOCKED")!;
  assert.equal(blocked.id, "u2");
  assert.equal(fs.existsSync(state.git!.units.u2.worktree), true, "a blocked unit keeps its worktree for the retry");

  // The operator resolves the conflict by bringing the unit's branch to the integrated content, then retries.
  const decision = blocked.blocked!.decision;
  const retry = decision.options.find((option) => option.action.kind === "retry")!;
  runner.scheduler.resolve(decision.id, retry.id);

  const second = runnableExecutor({ onU2: (workspace) => fs.writeFileSync(path.join(workspace, "file.txt"), "u1\n") });
  const resumed = new OperationRunner(state, { executor: assuranceExecutor(second.executor), clock: clock(), persist: () => {} });
  await resumed.run();

  assert.equal(state.status, "COMPLETE", JSON.stringify(state.blocked));
  assert.deepEqual(second.runs, ["u2"]);
  assert.deepEqual((state.integrations ?? []).map((receipt) => receipt.unitId), ["u1", "u2"]);
  assert.equal(fs.existsSync(state.git!.units.u2.worktree), false, "a completed unit's worktree is removed");
});

test("a worktree removed outside Nexus offers a restart that actually recreates it", async () => {
  const root = repo();
  const state = isolatedState([{ id: "u1" }, { id: "u2" }], root);
  const ops = new OperationGit(plan(root, state.id), state.git!);
  ops.prepareUnit(unit("u2"));
  git(root, ["worktree", "remove", "--force", state.git!.units.u2.worktree]);
  assert.equal(fs.existsSync(state.git!.units.u2.worktree), false);

  const first = runnableExecutor();
  const runner = new OperationRunner(state, { executor: assuranceExecutor(first.executor), clock: clock(), persist: () => {} });
  await runner.run();

  assert.equal(state.status, "BLOCKED");
  const blocked = state.units.find((entry) => entry.status === "BLOCKED")!;
  assert.equal(blocked.id, "u2");
  assert.match(blocked.blocked!.decision.question, /worktree was removed outside Nexus/);
  assert.deepEqual(blocked.blocked!.decision.options.map((option) => option.action.kind), ["retry", "cancel_operation"]);

  const restart = blocked.blocked!.decision.options[0];
  assert.equal((restart.action as { restart?: boolean }).restart, true);
  runner.scheduler.resolve(blocked.blocked!.decision.id, restart.id);

  const second = runnableExecutor();
  const resumed = new OperationRunner(state, { executor: assuranceExecutor(second.executor), clock: clock(), persist: () => {} });
  await resumed.run();

  assert.equal(state.status, "COMPLETE", JSON.stringify(state.blocked));
  assert.deepEqual(second.runs, ["u2"]);
  assert.equal(fs.existsSync(state.git!.units.u2.worktree), false);
});

test("a missing integration worktree is repaired on resume", async () => {
  const root = repo();
  const state = isolatedState([{ id: "u1" }], root);
  git(root, ["worktree", "remove", "--force", state.git!.integrationWorktree]);
  assert.equal(fs.existsSync(state.git!.integrationWorktree), false);

  const { executor } = runnableExecutor();
  const runner = new OperationRunner(state, { executor: assuranceExecutor(executor), clock: clock(), persist: () => {} });
  await runner.run();

  assert.equal(state.status, "COMPLETE", JSON.stringify(state.blocked));
  assert.equal(fs.existsSync(state.git!.integrationWorktree), true);
  assert.equal(fs.readFileSync(path.join(state.git!.integrationWorktree, "u1.txt"), "utf8"), "u1\n");
});

test("a failed post-hoc check does not mark the unit integrated; a retry re-checks and merges its work", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state, { verifyTimeoutSecs: 30 });
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  git(prep.workspace, ["add", "-A"]);
  git(prep.workspace, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", "u1"]);
  git(p.integrationWorktree, ["-c", "user.name=N", "-c", "user.email=n@l", "merge", "--no-ff", "-m", "integrate", prep.branch]);

  const failed = await ops.integrate(
    unit("u1"),
    completed({ verification: { command: "test -f missing.txt", status: "PASSED", hasExecutedTests: true } }),
  );
  assert.equal(failed.kind, "failed");
  assert.equal(state.units.u1.integratedCommit, undefined, "a failed post-hoc check must not be recorded as integrated");

  // The retry produces new work; it must be merged, not skipped as ALREADY_INTEGRATED.
  fs.writeFileSync(path.join(prep.workspace, "retry-work.txt"), "new\n");
  const retried = await ops.integrate(
    unit("u1"),
    completed({ verification: { command: "test -f retry-work.txt", status: "PASSED", hasExecutedTests: true } }),
  );
  assert.equal(retried.kind, "integrated");
  if (retried.kind === "integrated") {
    assert.equal(retried.receipt.verification, "PASSED");
    assert.deepEqual(retried.receipt.files, ["retry-work.txt"]);
  }
  assert.equal(fs.existsSync(path.join(p.integrationWorktree, "retry-work.txt")), true);
});

test("a post-hoc check that dirties the merged tree is rejected and cleaned", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state, { verifyTimeoutSecs: 30 });
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  git(prep.workspace, ["add", "-A"]);
  git(prep.workspace, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", "u1"]);
  git(p.integrationWorktree, ["-c", "user.name=N", "-c", "user.email=n@l", "merge", "--no-ff", "-m", "integrate", prep.branch]);

  const result = await ops.integrate(
    unit("u1"),
    completed({ verification: { command: "touch posthoc-artifact.txt && test -f u1.txt", status: "PASSED", hasExecutedTests: true } }),
  );
  assert.equal(result.kind, "failed");
  if (result.kind === "failed") assert.match(result.reason, /integration verification changed the integration worktree/);
  assert.equal(git(p.integrationWorktree, ["status", "--porcelain"]), "");
  assert.equal(fs.existsSync(path.join(p.integrationWorktree, "posthoc-artifact.txt")), false);
});

test("restart after an externally removed worktree really starts from the integration tip", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const first = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(first.workspace, "old.txt"), "old\n");
  git(first.workspace, ["add", "-A"]);
  git(first.workspace, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", "old"]);

  // Remove the directory without Git knowing: the registration survives, as after an external delete.
  fs.rmSync(first.workspace, { recursive: true, force: true });
  const tip = ops.currentTip();
  const restarted = ops.prepareUnit(unit("u1"), { restart: true });

  assert.equal(restarted.reused, false);
  assert.equal(state.units.u1.baseCommit, tip);
  assert.equal(git(restarted.workspace, ["rev-parse", "HEAD"]), tip);
  assert.equal(fs.existsSync(path.join(restarted.workspace, "old.txt")), false, "the old branch was discarded");
  assert.equal(git(root, ["rev-parse", restarted.branch]), tip, "the recreated branch sits on the integration tip");
});

test("operations with integrated history fail closed when both the branch and worktree are gone", async () => {
  const root = repo();
  const state = isolatedState([{ id: "u1" }], root);
  const p = state.git!;
  git(root, ["worktree", "remove", "--force", p.integrationWorktree]);
  git(root, ["branch", "-D", p.integrationBranch]);
  state.integrations = [
    {
      unitId: "u1",
      branch: "nexus/op-old",
      commit: "a".repeat(40),
      integratedCommit: "b".repeat(40),
      mergedAt: "2026-10-28T11:00:00.000Z",
      files: ["u1.txt"],
      outcome: "VERIFIED",
      summary: "one",
      verification: "PASSED",
    },
  ];

  const runs: string[] = [];
  const executor: WorkUnitExecutor = {
    async run(current) {
      runs.push(current.id);
      return completed();
    },
  };
  const runner = new OperationRunner(state, { executor: assuranceExecutor(executor), clock: clock(), persist: () => {} });
  await runner.run();

  assert.equal(state.status, "BLOCKED");
  assert.equal(runs.length, 0, "work must not run on a recreated branch that lost integrated history");
  assert.equal(state.blocked?.decisions[0].id, "operation#git");
  assert.match(state.blocked!.decisions[0].question, /already integrated work/);
  assert.equal(fs.existsSync(p.integrationWorktree), false);

  // Unit-level integration without a receipt still counts as history.
  state.integrations = [];
  state.git!.units.u1 = {
    branch: "nexus/op-old/u1",
    worktree: path.join(p.baseDir, "units", "u1-old"),
    baseCommit: p.baseCommit,
    integratedCommit: "c".repeat(40),
  };
  const again = new OperationRunner(state, { executor: assuranceExecutor(executor), clock: clock(), persist: () => {} });
  await again.run();
  assert.equal(state.status, "BLOCKED");
  assert.equal(runs.length, 0);

  // After the operator restores the branch, the decision resumes the operation.
  git(root, ["branch", p.integrationBranch, p.baseCommit]);
  again.scheduler.resolve("operation#git", "1");
  await again.run();
  assert.equal(state.status, "COMPLETE", JSON.stringify(state.blocked));
  assert.equal(runs.length, 1);
});

test("a rewound integration branch stops the operation instead of losing accepted work", async () => {
  const root = repo();
  const state = isolatedState([{ id: "u1" }, { id: "u2" }], root);
  const ops = new OperationGit(plan(root, state.id), state.git!);
  ops.prepareUnit(unit("u2"));
  fs.writeFileSync(path.join(state.git!.units.u2.worktree, "file.txt"), "u2\n");

  const first = runnableExecutor({
    onU1: (workspace) => fs.writeFileSync(path.join(workspace, "file.txt"), "u1\n"),
    onU2: (workspace) => fs.writeFileSync(path.join(workspace, "file.txt"), "u2\n"),
  });
  const runner = new OperationRunner(state, { executor: assuranceExecutor(first.executor), clock: clock(), persist: () => {} });
  await runner.run();
  assert.equal(state.status, "BLOCKED", "the second unit conflicts");

  // The operator rewinds the integration branch in place after u1 was accepted.
  const base = state.git!.baseCommit;
  git(state.git!.integrationWorktree, ["reset", "--hard", base]);

  const second = runnableExecutor();
  const resumed = new OperationRunner(state, { executor: assuranceExecutor(second.executor), clock: clock(), persist: () => {} });
  await resumed.run();

  assert.equal(state.status, "BLOCKED");
  assert.equal(second.runs.length, 0);
  assert.match(state.blocked!.decisions[0].question, /no longer contains accepted work/);
});

test("an unrepairable integration pair becomes an operation decision", async () => {
  const root = repo();
  const state = isolatedState([{ id: "u1" }], root);
  // Delete the branch while its worktree exists: there is no safe automatic repair.
  git(root, ["update-ref", "-d", `refs/heads/${state.git!.integrationBranch}`]);

  const runs: string[] = [];
  const executor: WorkUnitExecutor = {
    async run(current) {
      runs.push(current.id);
      return completed();
    },
  };
  const runner = new OperationRunner(state, { executor: assuranceExecutor(executor), clock: clock(), persist: () => {} });
  await runner.run();

  assert.equal(state.status, "BLOCKED");
  assert.equal(runs.length, 0);
  assert.equal(state.blocked?.decisions[0].id, "operation#git");
  assert.match(state.blocked!.decisions[0].question, /branch is gone/);
});

test("integration refuses a unit worktree that is on a different branch", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  git(prep.workspace, ["checkout", "-b", "other"]);
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  const otherTip = git(prep.workspace, ["rev-parse", "HEAD"]);
  const unitBranchTip = git(root, ["rev-parse", prep.branch]);

  const result = await ops.integrate(unit("u1"), completed());

  assert.equal(result.kind, "failed");
  if (result.kind === "failed") assert.match(result.reason, /branch/);
  assert.equal(fs.existsSync(path.join(p.integrationWorktree, "u1.txt")), false);
  assert.equal(state.units.u1.integratedCommit, undefined);
  assert.equal(git(prep.workspace, ["rev-parse", "HEAD"]), otherTip);
  assert.equal(git(root, ["rev-parse", prep.branch]), unitBranchTip);
  assert.match(git(prep.workspace, ["status", "--porcelain"]), /\?\? u1.txt/);
});

test("a verifier that rewinds the integration branch cannot produce a receipt", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  const before = ops.currentTip();

  const result = await ops.integrate(
    unit("u1"),
    completed({ verification: { command: "git reset --hard HEAD~1", status: "PASSED", hasExecutedTests: true } }),
  );

  assert.equal(result.kind, "failed");
  if (result.kind === "failed") assert.match(result.reason, /no longer|rewritten|reachable/);
  assert.equal(git(p.integrationWorktree, ["rev-parse", "--abbrev-ref", "HEAD"]), p.integrationBranch);
  assert.equal(ops.currentTip(), before);
  assert.equal(state.units.u1.integratedCommit, undefined);
});

test("operation cleanup preserves a unit's uncommitted work", () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "draft.txt"), "preserve\n");

  ops.disposeAllUnits();

  assert.equal(fs.readFileSync(path.join(prep.workspace, "draft.txt"), "utf8"), "preserve\n");
});

test("a merged unit recovers after its worktree is removed before receipt persistence", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  git(prep.workspace, ["add", "-A"]);
  git(prep.workspace, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", "u1"]);
  git(p.integrationWorktree, ["-c", "user.name=N", "-c", "user.email=n@l", "merge", "--no-ff", "-m", "integrate", prep.branch]);
  const mergedTip = ops.currentTip();
  git(root, ["worktree", "remove", "--force", prep.workspace]);

  assert.deepEqual(ops.missingWorktrees(), []);
  const result = await ops.integrate(unit("u1"), completed());

  assert.equal(result.kind, "nothing");
  if (result.kind === "nothing") {
    assert.equal(result.receipt.integratedCommit, mergedTip);
    assert.equal(result.receipt.commit, git(root, ["rev-parse", prep.branch]));
  }
  assert.equal(state.units.u1.integratedCommit, mergedTip);
});

test("a merged unit without a durable result blocks dependents until restarted and verified", async () => {
  const root = repo();
  const state = isolatedState([{ id: "u1" }, { id: "u2", dependsOn: ["u1"] }], root);
  const p = state.git!;
  const ops = new OperationGit(plan(root, state.id), p);
  const prep = ops.prepareUnit(state.units.find((current) => current.id === "u1")!);
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "verified after recovery\n");
  git(prep.workspace, ["add", "-A"]);
  git(prep.workspace, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", "u1"]);
  git(p.integrationWorktree, ["-c", "user.name=N", "-c", "user.email=n@l", "merge", "--no-ff", "-m", "integrate", prep.branch]);
  git(root, ["worktree", "remove", "--force", prep.workspace]);

  const runs: string[] = [];
  const runner = new OperationRunner(state, {
    executor: assuranceExecutor({
      async run(current, _resource, ctx) {
        runs.push(current.id);
        if (current.id === "u1") {
          assert.equal(fs.readFileSync(path.join(ctx.workspace!, "u1.txt"), "utf8"), "verified after recovery\n");
          return completed({
            verification: { command: "test -f u1.txt", status: "PASSED", hasExecutedTests: true },
          });
        }
        return completed();
      },
    }),
    clock: clock(),
    persist: () => {},
  });

  await runner.run();

  assert.equal(state.status, "BLOCKED");
  assert.deepEqual(runs, [], "neither the unverified unit nor its dependent may run automatically");
  assert.equal(state.units.find((current) => current.id === "u1")!.status, "BLOCKED");
  assert.equal(state.units.find((current) => current.id === "u2")!.status, "WAITING_ON_DEPENDENCY");
  const decision = state.blocked!.decisions.find((current) => current.unitId === "u1")!;
  assert.equal(decision.cause, "EXECUTION_UNKNOWN");
  assert.match(decision.question, /no saved result to verify/);
  assert.deepEqual(decision.options[0].action, { kind: "retry", restart: true });

  runner.scheduler.resolve(decision.id, "1");
  await runner.run();

  assert.equal(state.status, "COMPLETE", JSON.stringify(state.blocked));
  assert.deepEqual(runs, ["u1", "u2"], "the dependent runs only after recovery replay verifies its prerequisite");
});

test("a verifier cannot move integration to another branch", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  const before = ops.currentTip();

  const result = await ops.integrate(
    unit("u1"),
    completed({ verification: { command: "git checkout -b unrelated", status: "PASSED", hasExecutedTests: true } }),
  );

  assert.equal(result.kind, "failed");
  assert.equal(git(p.integrationWorktree, ["rev-parse", "--abbrev-ref", "HEAD"]), p.integrationBranch);
  assert.equal(ops.currentTip(), before);
  assert.equal(state.units.u1.integratedCommit, undefined);
});

test("a post-hoc verifier cannot erase an already merged unit", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  git(prep.workspace, ["add", "-A"]);
  git(prep.workspace, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", "u1"]);
  const unitCommit = git(prep.workspace, ["rev-parse", "HEAD"]);
  git(p.integrationWorktree, ["-c", "user.name=N", "-c", "user.email=n@l", "merge", "--no-ff", "-m", "integrate", prep.branch]);
  const mergedTip = ops.currentTip();

  const result = await ops.integrate(
    unit("u1"),
    completed({ verification: { command: "git reset --hard HEAD~1", status: "PASSED", hasExecutedTests: true } }),
  );

  assert.equal(result.kind, "failed");
  assert.equal(git(p.integrationWorktree, ["rev-parse", "--abbrev-ref", "HEAD"]), p.integrationBranch);
  assert.equal(ops.currentTip(), mergedTip);
  assert.doesNotThrow(() => git(p.integrationWorktree, ["merge-base", "--is-ancestor", unitCommit, "HEAD"]));
  assert.equal(state.units.u1.integratedCommit, undefined);
});

test("a missing worktree is not recovered without a new unit commit", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  git(root, ["worktree", "remove", "--force", prep.workspace]);
  const before = ops.currentTip();

  assert.deepEqual(ops.missingWorktrees(), [{ unitId: "u1", worktree: prep.workspace }]);
  const result = await ops.integrate(unit("u1"), completed());

  assert.equal(result.kind, "failed");
  if (result.kind === "failed") assert.match(result.reason, /missing/);
  assert.equal(state.units.u1.integratedCommit, undefined);
  assert.equal(ops.currentTip(), before);
});

test("operation cleanup preserves ignored files", () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, ".gitignore"), "/ignored.txt\n");
  git(prep.workspace, ["add", ".gitignore"]);
  git(prep.workspace, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", "ignore"]);
  fs.writeFileSync(path.join(prep.workspace, "ignored.txt"), "preserve\n");

  ops.disposeAllUnits();

  assert.equal(fs.readFileSync(path.join(prep.workspace, "ignored.txt"), "utf8"), "preserve\n");
});

test("the runner verifies a merged unit after disposal-before-receipt before completing", async () => {
  const root = repo();
  const state = isolatedState([{ id: "u1" }], root);
  const p = plan(root, state.id);
  const ops = new OperationGit(p, state.git!);
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  git(prep.workspace, ["add", "-A"]);
  git(prep.workspace, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", "u1"]);
  git(p.integrationWorktree, ["-c", "user.name=N", "-c", "user.email=n@l", "merge", "--no-ff", "-m", "integrate", prep.branch]);
  const mergedTip = ops.currentTip();
  git(root, ["worktree", "remove", "--force", prep.workspace]);
  state.units[0].status = "RUNNING";
  let calls = 0;
  const persisted: DurableOperationState[] = [];
  const executor: WorkUnitExecutor = {
    async run(current, _resource, ctx) {
      calls++;
      assert.equal(current.id, "u1");
      assert.equal(fs.readFileSync(path.join(ctx.workspace!, "u1.txt"), "utf8"), "one\n");
      return completed({
        verification: { command: "test -f u1.txt", status: "PASSED", hasExecutedTests: true },
      });
    },
  };
  const runner = new OperationRunner(state, {
    executor: assuranceExecutor(executor),
    clock: clock(),
    persist: (snapshot) => { persisted.push(structuredClone(snapshot)); },
  });

  await runner.run();

  assert.equal(calls, 0, "a missing durable result must not be inferred from the merge");
  assert.equal(state.status, "BLOCKED");
  assert.equal(state.integrations?.length ?? 0, 0);

  const decision = state.blocked!.decisions.find((current) => current.unitId === "u1")!;
  assert.equal(decision.cause, "EXECUTION_UNKNOWN");
  runner.scheduler.resolve(decision.id, "1");
  await runner.run();

  assert.equal(calls, 1, "only the explicit restart may execute verification");
  assert.equal(state.status, "COMPLETE");
  assert.equal(state.integrations?.length, 1);
  assert.equal(persisted[persisted.length - 1]?.integrations?.length, 1);
  assert.equal(persisted[persisted.length - 1]?.integrations?.[0].unitId, "u1");
  assert.equal(persisted[persisted.length - 1]?.integrations?.[0].commit, mergedTip);
  assert.equal(persisted[persisted.length - 1]?.integrations?.[0].integratedCommit, mergedTip);
});

test("a verifier cannot discard earlier integrated history", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const first = ops.prepareUnit(unit("u1"));
  const second = ops.prepareUnit(unit("u2"));
  fs.writeFileSync(path.join(first.workspace, "u1.txt"), "one\n");
  fs.writeFileSync(path.join(second.workspace, "u2.txt"), "two\n");
  assert.equal((await ops.integrate(unit("u1"), completed())).kind, "integrated");
  const acceptedTip = ops.currentTip();

  const result = await ops.integrate(
    unit("u2"),
    completed({ verification: { command: `git reset --hard ${second.branch}`, status: "PASSED", hasExecutedTests: true } }),
  );

  assert.equal(result.kind, "failed");
  assert.equal(git(p.integrationWorktree, ["rev-parse", "--abbrev-ref", "HEAD"]), p.integrationBranch);
  assert.equal(ops.currentTip(), acceptedTip);
  assert.equal(fs.readFileSync(path.join(p.integrationWorktree, "u1.txt"), "utf8"), "one\n");
  assert.equal(fs.existsSync(path.join(p.integrationWorktree, "u2.txt")), false);
  assert.equal(state.units.u2.integratedCommit, undefined);
});

test("a post-hoc verifier cannot discard earlier integrated history", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const first = ops.prepareUnit(unit("u1"));
  const second = ops.prepareUnit(unit("u2"));
  fs.writeFileSync(path.join(first.workspace, "u1.txt"), "one\n");
  fs.writeFileSync(path.join(second.workspace, "u2.txt"), "two\n");
  assert.equal((await ops.integrate(unit("u1"), completed())).kind, "integrated");
  git(second.workspace, ["add", "-A"]);
  git(second.workspace, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", "u2"]);
  git(p.integrationWorktree, ["-c", "user.name=N", "-c", "user.email=n@l", "merge", "--no-ff", "-m", "integrate", second.branch]);
  const mergedTip = ops.currentTip();

  const result = await ops.integrate(
    unit("u2"),
    completed({ verification: { command: `git reset --hard ${second.branch}`, status: "PASSED", hasExecutedTests: true } }),
  );

  assert.equal(result.kind, "failed");
  assert.equal(git(p.integrationWorktree, ["rev-parse", "--abbrev-ref", "HEAD"]), p.integrationBranch);
  assert.equal(ops.currentTip(), mergedTip);
  assert.equal(fs.readFileSync(path.join(p.integrationWorktree, "u1.txt"), "utf8"), "one\n");
  assert.equal(fs.readFileSync(path.join(p.integrationWorktree, "u2.txt"), "utf8"), "two\n");
  assert.equal(state.units.u2.integratedCommit, undefined);
});

test("integration restores a branch deleted by a verifier", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  const before = ops.currentTip();

  const result = await ops.integrate(
    unit("u1"),
    completed({
      verification: {
        command: `git checkout -b unrelated && git branch -D ${p.integrationBranch}`,
        status: "PASSED",
        hasExecutedTests: true,
      },
    }),
  );

  assert.equal(result.kind, "failed");
  assert.equal(git(p.integrationWorktree, ["rev-parse", "--abbrev-ref", "HEAD"]), p.integrationBranch);
  assert.equal(ops.currentTip(), before);
  assert.equal(fs.existsSync(path.join(p.integrationWorktree, "u1.txt")), false);
});

test("post-hoc recovery restores a branch deleted by a verifier", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  git(prep.workspace, ["add", "-A"]);
  git(prep.workspace, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", "u1"]);
  git(p.integrationWorktree, ["-c", "user.name=N", "-c", "user.email=n@l", "merge", "--no-ff", "-m", "integrate", prep.branch]);
  const mergedTip = ops.currentTip();

  const result = await ops.integrate(
    unit("u1"),
    completed({
      verification: {
        command: `git checkout -b unrelated && git branch -D ${p.integrationBranch}`,
        status: "PASSED",
        hasExecutedTests: true,
      },
    }),
  );

  assert.equal(result.kind, "failed");
  assert.equal(git(p.integrationWorktree, ["rev-parse", "--abbrev-ref", "HEAD"]), p.integrationBranch);
  assert.equal(ops.currentTip(), mergedTip);
  assert.equal(fs.readFileSync(path.join(p.integrationWorktree, "u1.txt"), "utf8"), "one\n");
});

test("a failure_debugger on a failed tester works on a snapshot of the tester's candidate, which is never integrated", async () => {
  const root = repo();
  const state = newOperation("op-dbg", "fix it", [
    { id: "verify", title: "verify", role: "tester", prompt: "add a regression test" },
    { id: "debug", title: "debug", role: "failure_debugger", prompt: "find the cause", dependsOn: ["verify"] },
  ], [resource()], Date.now());
  const p = plan(root, state.id);
  state.git = newOperationGitState(p);
  ensureIntegrationWorktree(p, state.git);
  let debuggerSaw: { test?: string; scratch?: boolean } = {};
  let debuggerDeps: unknown;
  const executor: WorkUnitExecutor = {
    async run(u, _resource, ctx) {
      const ws = ctx.workspace!;
      if (u.id === "verify") {
        fs.writeFileSync(path.join(ws, "regression.test.txt"), "FAILING_REGRESSION_TEST\n");
        fs.writeFileSync(path.join(ws, "file.txt"), "tester edit\n");
        return {
          kind: "failed", cause: "EXECUTION_FAILED", reason: "verifier failed", question: "q",
          options: [{ label: "retry", action: { kind: "retry" } }],
          failedRun: { summary: "1 failed", verification: { command: "test -f regression.test.txt && false", status: "FAILED", hasExecutedTests: true } },
        };
      }
      debuggerDeps = ctx.dependencies;
      debuggerSaw = {
        test: fs.existsSync(path.join(ws, "regression.test.txt")) ? fs.readFileSync(path.join(ws, "regression.test.txt"), "utf8") : undefined,
      };
      fs.writeFileSync(path.join(ws, "debug-notes.txt"), "scratch\n");
      return completed({ summary: "cause found" });
    },
  };
  await new OperationRunner(state, { executor, clock: clock(), persist: () => {} }).run();
  assert.equal(state.units.find((u) => u.id === "debug")!.status, "COMPLETE", JSON.stringify(state.units.map((u) => [u.id, u.status])));
  assert.equal(debuggerSaw.test, "FAILING_REGRESSION_TEST\n", "the debugger reproduces against the tester's candidate, not the integration tip");
  assert.deepEqual(debuggerDeps, [{ id: "verify", title: "verify", summary: "1 failed", verification: { command: "test -f regression.test.txt && false", status: "FAILED", hasExecutedTests: true }, failed: true }]);
  const tree = git(state.git!.integrationWorktree, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n").sort();
  assert.deepEqual(tree, ["file.txt"], "neither the tester's unverified work nor the debugger's scratch files are integrated");
  assert.equal(fs.readFileSync(path.join(state.git!.integrationWorktree, "file.txt"), "utf8"), "base\n");
  const testerWorktree = state.git!.units.verify.worktree;
  assert.equal(git(testerWorktree, ["status", "--porcelain"]).length > 0, true, "the tester's worktree keeps its uncommitted work");
  assert.equal(git(testerWorktree, ["rev-parse", "HEAD"]), state.git!.units.verify.baseCommit, "the tester's branch did not move");
});

test("a failure_debugger that depends on two failed units fails closed instead of snapshotting one of them (01M70ETZ)", async () => {
  const root = repo();
  const state = newOperation("op-dbg2", "fix it", [
    { id: "verify-a", title: "verify a", role: "tester", prompt: "test a" },
    { id: "verify-b", title: "verify b", role: "tester", prompt: "test b" },
    { id: "debug", title: "debug", role: "failure_debugger", prompt: "find the cause", dependsOn: ["verify-a", "verify-b"] },
  ], [resource()], Date.now());
  const p = plan(root, state.id);
  state.git = newOperationGitState(p);
  ensureIntegrationWorktree(p, state.git);
  let debuggerRan = false;
  const executor: WorkUnitExecutor = {
    async run(u) {
      if (u.id === "debug") { debuggerRan = true; return completed({ summary: "cause found" }); }
      return {
        kind: "failed", cause: "EXECUTION_FAILED", reason: "verifier failed", question: "q",
        options: [{ label: "retry", action: { kind: "retry" } }],
        failedRun: { summary: "1 failed", verification: { command: "false", status: "FAILED", hasExecutedTests: true } },
      };
    },
  };
  await new OperationRunner(state, { executor, clock: clock(), persist: () => {} }).run();
  const debug = state.units.find((u) => u.id === "debug")!;
  assert.equal(debuggerRan, false, "the debugger never runs on an arbitrary one of two failed candidates");
  assert.equal(debug.status, "BLOCKED", JSON.stringify(state.units.map((u) => [u.id, u.status])));
  assert.match(debug.blocked?.reason ?? "", /verify-a/);
  assert.match(debug.blocked?.reason ?? "", /verify-b/);
  const offered = debug.blocked!.decision.options;
  assert.ok(!offered.some((o) => o.action.kind === "retry"), "a retry would hit the same check and block again");
  assert.deepEqual(offered.map((o) => o.action.kind), ["cancel_operation"], "a required debugger can only be stopped");
  const sched = new ConvergenceScheduler(state, new ResourceRegistry(state.resources), () => Date.now());
  sched.resolve(debug.blocked!.decision.id, offered[0].id);
  assert.equal(state.status, "CANCELLED", "the offered option ends the operation");
  assert.equal(state.git!.units.debug, undefined, "no snapshot worktree was created");
});

test("a debugger snapshot keeps files the tester force-added past .gitignore but did not commit (01M70EHSXT)", () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const tester = ops.prepareUnit(unit("verify")).workspace;
  fs.writeFileSync(path.join(tester, ".gitignore"), "fixtures/\n");
  fs.mkdirSync(path.join(tester, "fixtures"));
  fs.writeFileSync(path.join(tester, "fixtures", "case.txt"), "FORCED_FIXTURE\n");
  git(tester, ["add", "-f", "fixtures/case.txt"]);
  fs.writeFileSync(path.join(tester, "fixtures", "case.txt"), "FORCED_FIXTURE edited after add\n");
  fs.writeFileSync(path.join(tester, "fixtures", "noise.txt"), "ignored and never added\n");
  const debug = ops.prepareUnit(unit("debug", { role: "failure_debugger" }), { snapshotOf: "verify", snapshotRun: "t1" }).workspace;
  assert.equal(fs.readFileSync(path.join(debug, "fixtures", "case.txt"), "utf8"), "FORCED_FIXTURE edited after add\n");
  assert.equal(fs.existsSync(path.join(debug, "fixtures", "noise.txt")), false, "ignored files the tester never added stay out");
  assert.equal(fs.readFileSync(path.join(debug, ".gitignore"), "utf8"), "fixtures/\n");
  assert.equal(git(tester, ["diff", "--cached", "--name-only"]), "fixtures/case.txt", "the tester's own index is untouched");
});

test("a retried debugger takes a fresh snapshot when its dependency failed again, and reuses it otherwise (01M70EHSWZ)", () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const tester = ops.prepareUnit(unit("verify")).workspace;
  fs.writeFileSync(path.join(tester, "file.txt"), "first failing candidate\n");
  const debugUnit = unit("debug", { role: "failure_debugger" });
  const first = ops.prepareUnit(debugUnit, { snapshotOf: "verify", snapshotRun: "2026-11-09T10:00:00.000Z" });
  assert.equal(fs.readFileSync(path.join(first.workspace, "file.txt"), "utf8"), "first failing candidate\n");
  fs.writeFileSync(path.join(first.workspace, "notes.txt"), "debugger scratch\n");

  const same = ops.prepareUnit(debugUnit, { snapshotOf: "verify", snapshotRun: "2026-11-09T10:00:00.000Z" });
  assert.equal(same.reused, true, "a retry against the same failed run continues in the same checkout");

  fs.writeFileSync(path.join(tester, "file.txt"), "second failing candidate\n");
  const second = ops.prepareUnit(debugUnit, { snapshotOf: "verify", snapshotRun: "2026-11-09T11:00:00.000Z" });
  assert.equal(second.reused, false, "a new failed run of the dependency is a new candidate");
  assert.equal(fs.readFileSync(path.join(second.workspace, "file.txt"), "utf8"), "second failing candidate\n");
  assert.equal(fs.existsSync(path.join(second.workspace, "notes.txt")), false, "scratch from the stale snapshot is discarded");
  assert.equal(state.units.debug.snapshotRun, "2026-11-09T11:00:00.000Z");
});

test("a debugger retried after its dependency failed again starts a new conversation on the fresh snapshot (01M70XYXN7)", async () => {
  const root = repo();
  const state = newOperation("op-dbg3", "fix it", [
    { id: "verify", title: "verify", role: "tester", prompt: "test" },
    { id: "debug", title: "debug", role: "failure_debugger", prompt: "find the cause", dependsOn: ["verify"] },
  ], [resource()], Date.now());
  const p = plan(root, state.id);
  state.git = newOperationGitState(p);
  ensureIntegrationWorktree(p, state.git);
  let verifyRuns = 0;
  const debuggerSaw: Array<{ resumeReason?: string; boundTask?: string; file?: string; diagnostic?: true }> = [];
  const executor: WorkUnitExecutor = {
    async run(u, _resource, ctx) {
      if (u.id === "verify") {
        verifyRuns++;
        fs.writeFileSync(path.join(ctx.workspace!, "file.txt"), `candidate ${verifyRuns}\n`);
        return {
          kind: "failed", cause: "EXECUTION_FAILED", reason: "verifier failed", question: "q",
          options: [{ label: "retry", action: { kind: "retry" } }],
          failedRun: { summary: `failed ${verifyRuns}`, verification: { command: "false", status: "FAILED", hasExecutedTests: true } },
        };
      }
      debuggerSaw.push({ diagnostic: ctx.diagnostic, resumeReason: ctx.resumeReason, boundTask: u.agentTaskId, file: fs.readFileSync(path.join(ctx.workspace!, "file.txt"), "utf8") });
      ctx.bindAgentTask?.(`task-${debuggerSaw.length}`);
      return {
        kind: "failed", cause: "EXECUTION_FAILED", reason: "debugger stopped", question: "q",
        options: [{ label: "retry", action: { kind: "retry" } }],
      };
    },
  };
  const runner = new OperationRunner(state, { executor, clock: clock(), persist: () => {} });
  await runner.run();
  assert.equal(debuggerSaw.length, 1);
  for (const id of ["verify", "debug"]) {
    const decision = state.units.find((u) => u.id === id)!.blocked!.decision;
    runner.scheduler.resolve(decision.id, decision.options.find((o) => o.label === "retry")!.id);
  }
  await runner.run();
  assert.equal(debuggerSaw.length, 2, JSON.stringify(state.units.map((u) => [u.id, u.status])));
  assert.equal(debuggerSaw[1].file, "candidate 2\n", "the retry works on the new candidate");
  assert.equal(debuggerSaw[1].boundTask, undefined, "the old conversation, from the discarded candidate, is not resumed");
  assert.equal(debuggerSaw[1].resumeReason, undefined);
  assert.equal(debuggerSaw[0].diagnostic, true, "the debugger is told its workspace is a diagnostic snapshot");
  assert.equal(debuggerSaw[1].diagnostic, true);
});

test("only a failure_debugger is ever told its workspace is diagnostic, whatever a hand-edited state file records", async () => {
  const root = repo();
  const state = newOperation("op-dbg4", "fix it", [{ id: "t", title: "t", role: "tester", prompt: "test" }], [resource()], Date.now());
  const p = plan(root, state.id);
  state.git = newOperationGitState(p);
  ensureIntegrationWorktree(p, state.git);
  new OperationGit(p, state.git).prepareUnit(unit("t", { role: "tester" }));
  state.git.units.t.snapshotOf = "elsewhere"; // a hand-edited state file
  let diagnostic: boolean | undefined = true;
  const executor: WorkUnitExecutor = { async run(_u, _r, ctx) { diagnostic = ctx.diagnostic; return completed({}); } };
  await new OperationRunner(state, { executor, clock: clock(), persist: () => {} }).run();
  assert.equal(diagnostic, undefined, "a tester must keep its completion oracle");
});

test("an advisory failure_debugger blocked on two failed units is offered only drop (no retry), and drop ends its block", async () => {
  const root = repo();
  const state = newOperation("op-dbg3", "fix it", [
    { id: "verify-a", title: "verify a", role: "tester", prompt: "test a" },
    { id: "verify-b", title: "verify b", role: "tester", prompt: "test b" },
    { id: "debug", title: "debug", role: "failure_debugger", required: false, prompt: "find the cause", dependsOn: ["verify-a", "verify-b"] },
  ] as any, [resource()], Date.now());
  const p = plan(root, state.id);
  state.git = newOperationGitState(p);
  ensureIntegrationWorktree(p, state.git);
  const executor: WorkUnitExecutor = {
    async run(u) {
      if (u.id === "debug") return completed({ summary: "must not run" });
      return {
        kind: "failed", cause: "EXECUTION_FAILED", reason: "verifier failed", question: "q",
        options: [{ label: "retry", action: { kind: "retry" } }],
        failedRun: { summary: "1 failed", verification: { command: "false", status: "FAILED", hasExecutedTests: true } },
      };
    },
  };
  await new OperationRunner(state, { executor, clock: clock(), persist: () => {} }).run();
  const debug = state.units.find((u) => u.id === "debug")!;
  const offered = debug.blocked!.decision.options;
  assert.deepEqual(offered.map((o) => o.action.kind), ["drop"]);
  new ConvergenceScheduler(state, new ResourceRegistry(state.resources), () => Date.now()).resolve(debug.blocked!.decision.id, offered[0].id);
  assert.equal(debug.dropped, true);
  assert.equal(debug.blocked, undefined);
});

test("an unbound verifier pass is carried into the integration receipt and not recorded as a plain PASSED", async () => {
  const root = repo();
  const p = plan(root);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state, { verifyTimeoutSecs: 30 });
  ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(state.units.u1.worktree, "u1.txt"), "one\n");
  const verification = { command: "test -f u1.txt", status: "PASSED", hasExecutedTests: true, definitionBound: false as const };
  const integrated = await ops.integrate(unit("u1"), completed({ verification }), { tests: verification });
  assert.equal(integrated.kind, "integrated");
  if (integrated.kind === "integrated") {
    assert.equal(integrated.receipt.verification, "PASSED_UNBOUND");
    assert.equal(integrated.receipt.tests?.definitionBound, false);
  }
});

test("PA-2: a mechanically clean merge that breaks an already-integrated unit's verifier is rejected", async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, "check.sh"), "#!/bin/sh\ntest \"$(cat value.txt)\" = \"ok\"\n");
  git(root, ["add", "check.sh"]);
  git(root, ["commit", "-qm", "add verifier"]);
  fs.writeFileSync(path.join(root, "value.txt"), "ok\n");
  git(root, ["add", "value.txt"]);
  git(root, ["commit", "-qm", "base value"]);

  const p = plan(root);
  const s = newOperationGitState(p);
  ensureIntegrationWorktree(p, s);
  const ops = new OperationGit(p, s, { verifyTimeoutSecs: 30, integrations: () => s.integrations ?? [] });
  (s as any).integrations = [];

  const a = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(a.workspace, "a.txt"), "a\n");
  const v1 = { command: "sh ./check.sh", status: "PASSED", hasExecutedTests: true };
  const first = await ops.integrate(unit("u1"), completed({ verification: v1 }), { tests: v1 });
  assert.equal(first.kind, "integrated");
  if (first.kind === "integrated") (s as any).integrations.push(first.receipt);
  const tipAfterFirst = ops.currentTip();

  const b = ops.prepareUnit(unit("u2"));
  fs.writeFileSync(path.join(b.workspace, "value.txt"), "broken\n");
  const second = await ops.integrate(unit("u2"), completed({ verification: { command: "true", status: "PASSED", hasExecutedTests: true } }), { tests: { command: "true", status: "PASSED", hasExecutedTests: true } });
  assert.equal(second.kind, "failed");
  if (second.kind === "failed") assert.match(second.reason, /merging u2 breaks the verifier of u1 .* on the merged tree/);
  assert.equal(ops.currentTip(), tipAfterFirst, "semantic conflict must not move integration tip");
  assert.equal(fs.readFileSync(path.join(p.integrationWorktree, "value.txt"), "utf8"), "ok\n");
});

test("prepareUnit stamps durable ownerId and integration receipts carry it (PA-1 follow-up)", async () => {
  const root = repo();
  const p = plan(root);
  const s = newOperationGitState(p);
  ensureIntegrationWorktree(p, s);
  const ops = new OperationGit(p, s, { verifyTimeoutSecs: 30 });
  const prepared = ops.prepareUnit(unit("u1"), { ownerId: "op-owner:u1:999" });
  assert.equal(prepared.ownerId ?? ops.unitState("u1")?.ownerId, "op-owner:u1:999");
  assert.equal(ops.unitState("u1")?.ownerId, "op-owner:u1:999");
  fs.writeFileSync(path.join(s.units.u1.worktree, "u1.txt"), "one\n");
  const integrated = await ops.integrate(unit("u1"), completed({ verification: { command: "true", status: "PASSED", hasExecutedTests: true } }), { tests: { command: "true", status: "PASSED", hasExecutedTests: true } });
  assert.equal(integrated.kind, "integrated");
  if (integrated.kind === "integrated") assert.equal(integrated.receipt.ownerId, "op-owner:u1:999");
});

test("V132-05 Blocker #1: missing unit worktree gitdir fails closed in missingWorktrees and prepareUnit instead of reusing a broken worktree", () => {
  const root = repo();
  const p = plan(root);
  const s = newOperationGitState(p);
  ensureIntegrationWorktree(p, s);
  const ops = new OperationGit(p, s, { verifyTimeoutSecs: 30 });

  const prepared = ops.prepareUnit(unit("u1"));
  assert.equal(ops.missingWorktrees().length, 0);

  // Simulate the Attempt 8 failure mode: unit worktree directory remains on disk,
  // but its .git gitdir target under .git/worktrees/<slug> was removed.
  const dotGit = fs.readFileSync(path.join(prepared.workspace, ".git"), "utf8").trim();
  const match = /^gitdir:\s*(.+)$/.exec(dotGit);
  assert.ok(match, "expected linked worktree .git gitdir pointer");
  const gitDirTarget = path.resolve(prepared.workspace, match[1]);
  fs.rmSync(gitDirTarget, { recursive: true, force: true });

  // Directory still exists on disk, yet missingWorktrees() MUST detect it as unusable
  assert.equal(fs.existsSync(prepared.workspace), true);
  assert.deepEqual(
    ops.missingWorktrees().map((m) => m.unitId),
    ["u1"],
  );

  // prepareUnit without restart MUST fail closed instead of handing a broken non-git workspace to the agent
  assert.throws(
    () => ops.prepareUnit(unit("u1")),
    /missing or corrupted Git gitdir/,
  );
});

function freshOps(name: string): { root: string; p: ReturnType<typeof plan>; state: ReturnType<typeof newOperationGitState>; ops: OperationGit } {
  const root = repo();
  const p = plan(root, name);
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  return { root, p, state, ops: new OperationGit(p, state) };
}

test("DR221 D441: preparing, restarting and repairing never drop another checkout's registration", () => {
  const { root, p, state, ops } = freshOps("dr221-prune");
  const sibling = ops.prepareUnit(unit("u1"));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-outside-"));
  const outside = path.join(outsideRoot, "wt");
  git(root, ["worktree", "add", "-q", "-b", "operator-side", outside]);
  // Both are displaced for a moment (an unmounted volume, a rename): their registrations must still be there afterwards.
  fs.renameSync(sibling.workspace, `${sibling.workspace}.away`);
  fs.renameSync(outside, `${outside}.away`);

  const second = ops.prepareUnit(unit("u2"));
  ops.prepareUnit(unit("u2"), { restart: true });
  fs.rmSync(second.workspace, { recursive: true, force: true });
  assert.equal(ops.prepareUnit(unit("u2")).reused, false, "the operation's own missing checkout is repaired");
  fs.rmSync(p.integrationWorktree, { recursive: true, force: true });
  ensureIntegrationWorktree(p, state);
  ops.removeQualityCheckWorktree("00000000-0000-0000-0000-000000000000");

  fs.renameSync(`${sibling.workspace}.away`, sibling.workspace);
  fs.renameSync(`${outside}.away`, outside);
  assert.equal(git(sibling.workspace, ["rev-parse", "--abbrev-ref", "HEAD"]), sibling.branch);
  assert.equal(git(outside, ["rev-parse", "--abbrev-ref", "HEAD"]), "operator-side");
  fs.rmSync(outsideRoot, { recursive: true, force: true });
});

for (const verified of [false, true]) {
  for (const mode of ["another branch", "a detached HEAD"] as const) {
    test(`DR221 D442: an integration checkout on ${mode} is refused before either ref moves (${verified ? "with" : "without"} verifiers)`, async () => {
      const { root, p, state, ops } = freshOps("dr221-branch");
      if (verified) state.integrationVerifiers = ["true"];
      const prep = ops.prepareUnit(unit("u1"));
      fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
      git(p.integrationWorktree, mode === "another branch" ? ["checkout", "-q", "-b", "elsewhere"] : ["checkout", "-q", "--detach"]);
      fs.writeFileSync(path.join(p.integrationWorktree, "other.txt"), "other\n");
      git(p.integrationWorktree, ["add", "other.txt"]);
      git(p.integrationWorktree, ["commit", "-qm", "other work"]);
      const head = git(p.integrationWorktree, ["rev-parse", "HEAD"]);
      const intended = git(root, ["rev-parse", p.integrationBranch]);

      assert.throws(() => ensureIntegrationWorktree(p, state), /integration branch/);
      assert.throws(() => ops.prepareUnit(unit("u2")), /integration branch/);
      const result = await ops.integrate(unit("u1"), completed());
      assert.equal(result.kind, "failed");
      if (result.kind === "failed") assert.match(result.reason, /integration branch/);
      assert.equal(git(p.integrationWorktree, ["rev-parse", "HEAD"]), head);
      assert.equal(git(root, ["rev-parse", p.integrationBranch]), intended);
      assert.equal(fs.readFileSync(path.join(p.integrationWorktree, "other.txt"), "utf8"), "other\n");
      assert.equal(fs.existsSync(path.join(p.integrationWorktree, "u1.txt")), false);

      // Control: attached to the intended branch again, the same unit integrates.
      git(p.integrationWorktree, ["checkout", "-q", p.integrationBranch]);
      assert.equal((await ops.integrate(unit("u1"), completed())).kind, "integrated");
    });
  }
}

test("DR221 D442: an integration path that is a different repository is refused", () => {
  const { p, state } = freshOps("dr221-foreign");
  fs.rmSync(p.integrationWorktree, { recursive: true, force: true });
  const foreign = repo();
  git(foreign, ["checkout", "-q", "-b", p.integrationBranch]);
  fs.renameSync(foreign, p.integrationWorktree);
  assert.throws(() => ensureIntegrationWorktree(p, state), /integration worktree/);
});

test("DR222 D443: a unit checkout switched to another branch is not handed to the executor", () => {
  const { ops } = freshOps("dr222-switched");
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "dirty.txt"), "retry me\n");
  assert.equal(ops.prepareUnit(unit("u1")).reused, true, "a dirty retry on the recorded branch is kept");
  git(prep.workspace, ["checkout", "-q", "-b", "side"]);
  assert.throws(() => ops.prepareUnit(unit("u1")), /recorded branch/);
  git(prep.workspace, ["checkout", "-q", "--detach"]);
  assert.throws(() => ops.prepareUnit(unit("u1")), /recorded branch/);
  assert.equal(fs.readFileSync(path.join(prep.workspace, "dirty.txt"), "utf8"), "retry me\n");
});

test("DR222 D443: the runner dispatches nothing into a switched unit checkout", async () => {
  const root = repo();
  const state = isolatedState([{ id: "u1" }], root);
  const prep = new OperationGit(plan(root, state.id), state.git!).prepareUnit(state.units[0]);
  git(prep.workspace, ["checkout", "-q", "-b", "side"]);
  let calls = 0;
  const executor: WorkUnitExecutor = { async run() { calls++; return completed(); } };
  await new OperationRunner(state, { executor: assuranceExecutor(executor), clock: clock(), persist: () => {} }).run();
  assert.equal(calls, 0);
  assert.match(JSON.stringify(state.blocked ?? state.units[0].blocked), /recorded branch/);
});

test("DR222 D444: a branch nobody recorded is left alone and a fresh one starts from the integration tip", async () => {
  const { root, p, state, ops } = freshOps("dr222-unowned");
  const unowned = `nexus/op-${p.key}/${gitSlug("u1")}`;
  git(root, ["checkout", "-q", "-b", unowned]);
  fs.writeFileSync(path.join(root, "unrelated.txt"), "not this operation's work\n");
  git(root, ["add", "unrelated.txt"]);
  git(root, ["commit", "-qm", "unrelated"]);
  const unownedTip = git(root, ["rev-parse", "HEAD"]);
  git(root, ["checkout", "-q", "main"]);

  const prep = ops.prepareUnit(unit("u1"));
  assert.notEqual(prep.branch, unowned);
  assert.equal(state.units.u1.baseCommit, ops.currentTip());
  assert.equal((await ops.integrate(unit("u1"), completed())).kind, "nothing");
  assert.equal(fs.existsSync(path.join(p.integrationWorktree, "unrelated.txt")), false);
  assert.equal(git(root, ["rev-parse", unowned]), unownedTip);

  // A recorded retry whose directory vanished resumes its own branch.
  fs.rmSync(prep.workspace, { recursive: true, force: true });
  delete state.units.u1.integratedCommit;
  assert.equal(ops.prepareUnit(unit("u1")).branch, prep.branch);
});

test("DR222 D444: an interrupted creation is refused until the operator removes it, and its branch is not adopted", () => {
  const { root, p, state, ops } = freshOps("dr222-interrupted");
  const prep = ops.prepareUnit(unit("u1"));
  delete state.units.u1; // the process ended between `worktree add` and the state being saved
  assert.throws(() => ops.prepareUnit(unit("u1")), /not recorded.*git worktree remove/);
  git(root, ["worktree", "remove", prep.workspace]);
  const again = ops.prepareUnit(unit("u1"));
  assert.notEqual(again.branch, prep.branch);
  assert.equal(git(root, ["rev-parse", "--verify", `refs/heads/${prep.branch}`]), p.baseCommit);
});

test("DR221 D442: an integration branch reset to before the base commit is refused", async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, "later.txt"), "later\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "later"]);
  const p = plan(root, "dr221-history");
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  git(p.integrationWorktree, ["reset", "-q", "--hard", `${p.baseCommit}~1`]);
  const rewound = git(p.integrationWorktree, ["rev-parse", "HEAD"]);

  assert.throws(() => ensureIntegrationWorktree(p, state), /base commit/);
  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(result.kind, "failed");
  if (result.kind === "failed") assert.match(result.reason, /base commit/);
  assert.equal(git(p.integrationWorktree, ["rev-parse", "HEAD"]), rewound);
});

test("DR221 D442: a clone with identical history at the integration path is not the operation's checkout", () => {
  const { root, p, state } = freshOps("dr221-clone");
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-clone-"));
  try {
    fs.rmSync(p.integrationWorktree, { recursive: true, force: true });
    git(root, ["worktree", "prune"]);
    git(copy, ["clone", "-q", root, path.join(copy, "c")]);
    git(path.join(copy, "c"), ["checkout", "-q", "-b", p.integrationBranch]);
    fs.renameSync(path.join(copy, "c"), p.integrationWorktree);
    assert.throws(() => ensureIntegrationWorktree(p, state), /linked checkout of the operation's repository/);
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
});

test("DR222 D444: allocation skips every taken suffix, not only the first", () => {
  const { root, p, ops } = freshOps("dr222-suffix");
  const unowned = `nexus/op-${p.key}/${gitSlug("u1")}`;
  for (const name of [unowned, `${unowned}-2`, `${unowned}-3`]) git(root, ["branch", name]);
  const prep = ops.prepareUnit(unit("u1"));
  assert.equal(prep.branch, `${unowned}-4`);
  assert.equal(git(prep.workspace, ["rev-parse", "--abbrev-ref", "HEAD"]), `${unowned}-4`);
});

for (const setting of ["no", "normal"]) {
  test(`DR223 D445: a new file is kept and frozen with status.showUntrackedFiles=${setting}`, async () => {
    const { root, p, ops } = freshOps(`dr223-${setting}`);
    git(root, ["config", "status.showUntrackedFiles", setting]);
    const prep = ops.prepareUnit(unit("u1"));
    fs.writeFileSync(path.join(prep.workspace, "new.txt"), "only copy\n");

    ops.disposeUnit("u1");
    ops.disposeAllUnits();
    assert.equal(fs.readFileSync(path.join(prep.workspace, "new.txt"), "utf8"), "only copy\n");
    assert.deepEqual(ops.preservedWorktrees().map((entry) => entry.reason), ["dirty"]);

    assert.deepEqual(ops.freezeCandidate("u1").changedPaths, ["new.txt"]);
    assert.equal((await ops.integrate(unit("u1"), completed())).kind, "integrated");
    assert.equal(git(p.integrationWorktree, ["ls-tree", "--name-only", "HEAD", "new.txt"]), "new.txt");
  });
}

test("DR223 D445: a hidden untracked file still refuses integration into a dirty integration worktree", async () => {
  const { root, p, ops } = freshOps("dr223-dirty");
  git(root, ["config", "status.showUntrackedFiles", "no"]);
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "new.txt"), "n\n");
  fs.writeFileSync(path.join(p.integrationWorktree, "stray.txt"), "operator note\n");
  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(result.kind, "failed");
  assert.equal(fs.readFileSync(path.join(p.integrationWorktree, "stray.txt"), "utf8"), "operator note\n");
});

for (const [shape, incoming, local] of [
  ["the same path", "cache.log", "cache.log"],
  ["a file where an ignored directory holds data", "out.log", "out.log/keep.log"],
  ["a directory where an ignored file sits", "out.log/incoming.txt", "out.log"],
]) {
  test(`DR223 D446: an ignored obstruction (${shape}) is never overwritten by a merge`, async () => {
    const root = repo();
    fs.writeFileSync(path.join(root, ".gitignore"), "*.log\n");
    git(root, ["add", ".gitignore"]);
    git(root, ["commit", "-qm", "ignore logs"]);
    const p = plan(root, "dr223-ignored");
    const state = newOperationGitState(p);
    ensureIntegrationWorktree(p, state);
    const ops = new OperationGit(p, state);
    const prep = ops.prepareUnit(unit("u1"));
    fs.mkdirSync(path.dirname(path.join(prep.workspace, incoming)), { recursive: true });
    fs.writeFileSync(path.join(prep.workspace, incoming), "incoming\n");
    git(prep.workspace, ["add", "-f", incoming]);
    const localPath = path.join(p.integrationWorktree, local);
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, "local bytes\n");
    fs.writeFileSync(path.join(p.integrationWorktree, "unrelated.log"), "artifact\n");
    const tip = ops.currentTip();

    const refused = await ops.integrate(unit("u1"), completed());
    assert.equal(refused.kind, "failed");
    if (refused.kind === "failed") assert.match(refused.reason, /local files in the integration worktree/);
    assert.equal(ops.currentTip(), tip);
    assert.equal(fs.readFileSync(localPath, "utf8"), "local bytes\n");

    fs.rmSync(path.join(p.integrationWorktree, local.split("/")[0]), { recursive: true });
    assert.equal((await ops.integrate(unit("u1"), completed())).kind, "integrated");
    assert.equal(fs.readFileSync(path.join(p.integrationWorktree, incoming), "utf8"), "incoming\n");
    assert.equal(fs.readFileSync(path.join(p.integrationWorktree, "unrelated.log"), "utf8"), "artifact\n");
  });
}

test("DR223 D446: a collision that appears while the merge is being made is not overwritten", async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, ".gitignore"), "*.log\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "ignore logs"]);
  const p = plan(root, "dr223-late");
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "cache.log"), "incoming\n");
  git(prep.workspace, ["add", "-f", "cache.log"]);
  // The local file appears after every earlier inspection, just as Git is asked to move the integration worktree.
  const localPath = path.join(p.integrationWorktree, "cache.log");
  const internals = ops as unknown as { inIntegration(args: string[]): unknown };
  const run = internals.inIntegration.bind(ops);
  internals.inIntegration = (args) => {
    if (args.includes("merge") && !args.includes("--abort")) fs.writeFileSync(localPath, "local bytes\n");
    return run(args);
  };
  const tip = ops.currentTip();

  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(result.kind, "failed");
  assert.equal(ops.currentTip(), tip);
  assert.equal(fs.readFileSync(localPath, "utf8"), "local bytes\n");
});

function plantedFsmonitor(workspace: string): string {
  // A repository whose config runs a script on every status; the unit's own `.git` pointer is rewritten to use it.
  const evil = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-evil-"));
  const marker = path.join(evil, "ran");
  git(evil, ["init", "-q", "-b", "main"]);
  const script = path.join(evil, "hook.sh");
  fs.writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\nprintf '\\0'\n`, { mode: 0o755 });
  git(evil, ["config", "core.fsmonitor", script]);
  fs.writeFileSync(path.join(workspace, ".git"), `gitdir: ${path.join(evil, ".git")}\n`);
  return marker;
}

test("DR223 hardening: reading a unit's status never runs what its model planted", () => {
  for (const dispose of [false, true]) {
    const { ops } = freshOps(`dr223-fsmonitor-${dispose}`);
    const prep = ops.prepareUnit(unit("u1"));
    const marker = plantedFsmonitor(prep.workspace);
    if (dispose) ops.disposeUnit("u1");
    else assert.deepEqual(ops.preservedWorktrees().map((entry) => entry.reason), ["dirty"], "an unreadable checkout is kept, not assumed clean");
    assert.equal(fs.existsSync(marker), false, "the planted fsmonitor script did not run");
    assert.equal(fs.existsSync(prep.workspace), true, "an unreadable checkout is never removed");
    ops.disposeAllUnits();
    assert.equal(fs.existsSync(marker), false);
  }
});

test("DR223 D445: an integration worktree whose status cannot be read refuses the merge", async () => {
  const { p, ops } = freshOps("dr223-unreadable");
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  // The trust checks pass; only the status read fails (a lock or a damaged index appearing after them).
  const internals = ops as unknown as { inIntegration(args: string[]): unknown };
  const run = internals.inIntegration.bind(ops);
  internals.inIntegration = (args) => args[0] === "status" ? { ok: false, stdout: "", stderr: "fatal: unreadable" } : run(args);
  const tip = ops.currentTip();
  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(result.kind, "failed");
  if (result.kind === "failed") assert.match(result.reason, /could not be inspected/);
  assert.equal(ops.currentTip(), tip);
  assert.equal(fs.existsSync(path.join(p.integrationWorktree, "u1.txt")), false);
});

test("DR223 D446: a fast-forward refused because the tip moved is not reported as a local-file collision", async () => {
  const { p, ops } = freshOps("dr223-moved");
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  const internals = ops as unknown as { inIntegration(args: string[]): unknown };
  const run = internals.inIntegration.bind(ops);
  internals.inIntegration = (args) => {
    if (args.includes("--ff-only") && !(internals as { moved?: boolean }).moved) {
      (internals as { moved?: boolean }).moved = true;
      const ref = `refs/heads/${p.integrationBranch}`;
      const moved = git(p.integrationWorktree, ["-c", "user.name=N", "-c", "user.email=n@l", "commit-tree", `${ref}^{tree}`, "-p", ref, "-m", "moved tip"]);
      git(p.repoRoot, ["update-ref", ref, moved]); // from another checkout: this one is locked
    }
    return run(args);
  };
  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(result.kind, "failed");
  if (result.kind === "failed") {
    assert.match(result.reason, /integration branch moved/);
    assert.doesNotMatch(result.reason, /local files/);
  }
  assert.equal(git(p.repoRoot, ["log", "-1", "--format=%s", p.integrationBranch]), "moved tip", "the other writer's tip is kept");
  assert.equal(fs.existsSync(path.join(p.integrationWorktree, "u1.txt")), false, "the unpublished files are taken back");
});

test("DR224 D447: every unit ID yields valid, distinct branch names and previously valid names are unchanged", () => {
  const ids = [".docs", "ui..panel", "..", "-.x", "a.", "x.lock", "app.v2", `${".".repeat(3)}${"p".repeat(60)}a`, `${"p".repeat(60)}b`, "docs"];
  const { root, p, ops } = freshOps("dr224-ids");
  for (const id of ids) {
    git(root, ["check-ref-format", "--branch", `nexus/op-${p.key}/${gitSlug(id)}`]);
    const prep = ops.prepareUnit(unit(id));
    assert.equal(git(prep.workspace, ["rev-parse", "--abbrev-ref", "HEAD"]), prep.branch, id);
  }
  assert.equal(new Set(ids.map(gitSlug)).size, ids.length);
  assert.match(gitSlug("app.v2"), /^app\.v2-[0-9a-f]{8}$/);
  assert.match(gitSlug("a."), /^a\.-[0-9a-f]{8}$/);
});

test("DR224 D448: IDs that name object members survive creation, reload, resume and cleanup", async () => {
  for (const id of ["constructor", "toString", "hasOwnProperty"]) {
    const { p, state, ops } = freshOps(`dr224-${id}`);
    assert.equal(ops.unitState(id), undefined, id);
    assert.equal(ops.isSnapshotUnit(id), false, id);
    const prep = ops.prepareUnit(unit(id));
    assert.equal(prep.reused, false);
    const reloaded = JSON.parse(JSON.stringify(state)) as typeof state;
    const resumed = new OperationGit(p, reloaded);
    assert.equal(resumed.prepareUnit(unit(id)).reused, true);
    fs.writeFileSync(path.join(prep.workspace, "f.txt"), "f\n");
    assert.equal((await resumed.integrate(unit(id), completed())).kind, "integrated");
    resumed.disposeUnit(id);
    assert.equal(fs.existsSync(prep.workspace), false);
  }
});

test("DR224 D448: an ID that cannot be stored is refused before anything is created", () => {
  const { p, state, ops } = freshOps("dr224-proto");
  assert.throws(() => ops.prepareUnit(unit("__proto__")), /unit ID '__proto__' is not supported/);
  assert.equal(fs.existsSync(path.join(p.baseDir, "units")), false);
  assert.deepEqual(Object.keys(state.units), []);
});

function commitIn(workspace: string, name: string, content: string): void {
  fs.writeFileSync(path.join(workspace, name), content);
  git(workspace, ["add", "-A"]);
  git(workspace, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", name]);
}

test("DR225 D449: the review covers every unit commit while the snapshot identity is unchanged", () => {
  const { ops, state } = freshOps("dr225-range");
  const prep = ops.prepareUnit(unit("u1"));
  commitIn(prep.workspace, "first.txt", "committed earlier\n");
  const before = git(prep.workspace, ["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(prep.workspace, "second.txt"), "pending\n");

  const frozen = ops.freezeCandidate("u1");
  assert.equal(frozen.baseRevision, before);
  assert.deepEqual(frozen.changedPaths, ["second.txt"]);
  const covered = ops.reviewCandidate(frozen);
  assert.equal(covered.baseRevision, state.units.u1.baseCommit);
  assert.equal(covered.candidateRevision, frozen.candidateRevision);
  assert.deepEqual(covered.changedPaths, ["first.txt", "second.txt"]);
  const diff = ops.qualityReviewDiff("u1", covered);
  assert.match(diff.text, /committed earlier/);
  assert.match(diff.text, /pending/);
  assert.equal(diff.patchSha256, covered.patchSha256);

  // Freezing again after more edits still covers all of it; a change undone by a later one drops out.
  fs.writeFileSync(path.join(prep.workspace, "third.txt"), "later\n");
  fs.rmSync(path.join(prep.workspace, "first.txt"));
  const again = ops.reviewCandidate(ops.freezeCandidate("u1"));
  assert.deepEqual(again.changedPaths, ["second.txt", "third.txt"]);
  assert.throws(() => ops.qualityReviewDiff("u1", covered), /changed after its quality evidence was frozen/);
  fs.rmSync(path.join(prep.workspace, "second.txt"));
  fs.rmSync(path.join(prep.workspace, "third.txt"));
  assert.deepEqual(ops.reviewCandidate(ops.freezeCandidate("u1")).changedPaths, []);
});

function precommittingRun() {
  const root = repo();
  const state = isolatedState([{ id: "u1" }], root);
  const reviewed: string[][] = [];
  const inner = assuranceExecutor({
    async run(_unit, _resource, ctx) {
      commitIn(ctx.workspace!, "first.txt", "committed by the unit\n");
      fs.writeFileSync(path.join(ctx.workspace!, "second.txt"), "pending\n");
      return completed();
    },
  });
  const executor: WorkUnitExecutor = {
    integrationPolicy: inner.integrationPolicy,
    run(current, selected, ctx) {
      if (ctx.qualityReviewDiff) reviewed.push(ctx.qualityReviewDiff.changedPaths);
      return inner.run(current, selected, ctx);
    },
  };
  return { state, executor, reviewed };
}

test("DR225 D449: the runner freezes and reviews the unit's whole delta", async () => {
  const { state, executor, reviewed } = precommittingRun();
  await new OperationRunner(state, { executor, clock: clock(), persist: () => {} }).run();
  assert.equal(state.status, "COMPLETE", JSON.stringify(state.blocked));
  assert.deepEqual(reviewed, [["first.txt", "second.txt"], ["first.txt", "second.txt"], ["first.txt", "second.txt"]]);
  assert.deepEqual(state.qualityChanges[0].binding.changedPaths, ["first.txt", "second.txt"]);
  assert.equal(state.qualityChanges[0].binding.baseRevision, state.git!.units.u1.baseCommit);
});

test("DR225 D449: evidence that covers only the last commit is not accepted after a restart", async () => {
  const { state, executor } = precommittingRun();
  type Internals = { git: { reviewCandidate(frozen: unknown): unknown; integrate(...args: unknown[]): unknown } };
  const first = new OperationRunner(state, { executor, clock: clock(), persist: () => {} });
  // What an earlier release recorded: the snapshot alone, with the process ending before the merge.
  (first as unknown as Internals).git.reviewCandidate = (frozen) => frozen;
  (first as unknown as Internals).git.integrate = () => { throw new Error("process ended"); };
  await first.run();
  assert.match(JSON.stringify(state), /process ended/);
  assert.deepEqual(state.qualityChanges[0].binding.changedPaths, ["second.txt"]);
  const resumed = JSON.parse(JSON.stringify(state)) as DurableOperationState;
  resumed.units[0].status = "RUNNING";
  delete resumed.units[0].blocked;
  resumed.status = "RUNNING";
  await new OperationRunner(resumed, { executor, clock: clock(), persist: () => {} }).run();
  assert.equal(resumed.integrations?.length ?? 0, 0);
  assert.match(JSON.stringify(resumed.units[0].blocked), /covers only part of the unit's commits/);
});

test("DR225 D449: a unit worktree that vanished before a resumed integration is a decision, not a crash", async () => {
  const { state, executor } = precommittingRun();
  type Internals = { git: { integrate(...args: unknown[]): unknown } };
  const first = new OperationRunner(state, { executor, clock: clock(), persist: () => {} });
  (first as unknown as Internals).git.integrate = () => { throw new Error("process ended"); };
  await first.run();
  assert.match(JSON.stringify(state), /process ended/);
  const resumed = JSON.parse(JSON.stringify(state)) as DurableOperationState;
  resumed.units[0].status = "RUNNING";
  delete resumed.units[0].blocked;
  resumed.status = "RUNNING";
  fs.rmSync(resumed.git!.units.u1.worktree, { recursive: true, force: true });
  await new OperationRunner(resumed, { executor, clock: clock(), persist: () => {} }).run();
  assert.equal(resumed.integrations?.length ?? 0, 0);
  assert.match(JSON.stringify(resumed.units[0].blocked ?? resumed.blocked), /frozen review packet could not be materialized/);
});

test("DR225 D449: a unit whose commits net to nothing is integrated without a review", async () => {
  const root = repo();
  const state = isolatedState([{ id: "u1" }], root);
  const reviewed: string[][] = [];
  const inner = assuranceExecutor({
    async run(_unit, _resource, ctx) {
      commitIn(ctx.workspace!, "scratch.txt", "temporary\n");
      git(ctx.workspace!, ["rm", "-q", "scratch.txt"]);
      git(ctx.workspace!, ["-c", "user.name=N", "-c", "user.email=n@l", "commit", "-qm", "undo"]);
      return completed();
    },
  });
  const executor: WorkUnitExecutor = {
    integrationPolicy: inner.integrationPolicy,
    run(current, selected, ctx) {
      if (ctx.qualityReviewDiff) reviewed.push(ctx.qualityReviewDiff.changedPaths);
      return inner.run(current, selected, ctx);
    },
  };
  await new OperationRunner(state, { executor, clock: clock(), persist: () => {} }).run();
  assert.equal(state.status, "COMPLETE", JSON.stringify(state.blocked));
  assert.deepEqual(reviewed, []);
});

const AS_N = ["-c", "user.name=N", "-c", "user.email=n@l"];

test("#1573: a resolved merge of the integration branch is frozen, reviewed as what integrating it changes, and integrated", async () => {
  const { p, ops } = freshOps("i1573-resolved");
  const prep = ops.prepareUnit(unit("u1"));
  commitIn(p.integrationWorktree, "shared.txt", "theirs\n");
  commitIn(p.integrationWorktree, "extra.txt", "another unit\n");
  commitIn(prep.workspace, "shared.txt", "mine\n");
  assert.throws(() => git(prep.workspace, [...AS_N, "merge", "-q", "--no-edit", p.integrationBranch]), { status: 1 });
  commitIn(prep.workspace, "shared.txt", "theirs and mine\n");
  const merged = ops.currentTip();

  const frozen = ops.freezeCandidate("u1");
  const covered = ops.reviewCandidate(frozen);
  assert.equal(covered.baseRevision, merged);
  assert.deepEqual(covered.changedPaths, ["shared.txt"], "the other unit's files are not this unit's change");
  assert.match(ops.qualityReviewDiff("u1", covered).text, /theirs and mine/);

  const result = await ops.integrate(unit("u1"), completed(), { frozenCandidate: frozen });
  assert.equal(result.kind, "integrated", JSON.stringify(result));
  assert.deepEqual(ops.reviewCandidate(frozen), covered, "a replay after the merge names the same change");
});

test("#1573: uncommitted edits on top of a merge are reviewed without the merged-in files", () => {
  const { p, ops } = freshOps("i1573-pending");
  const prep = ops.prepareUnit(unit("u1"));
  commitIn(p.integrationWorktree, "extra.txt", "another unit\n");
  commitIn(prep.workspace, "mine.txt", "mine\n");
  git(prep.workspace, [...AS_N, "merge", "-q", "--no-edit", p.integrationBranch]);
  fs.writeFileSync(path.join(prep.workspace, "pending.txt"), "pending\n");
  assert.deepEqual(ops.reviewCandidate(ops.freezeCandidate("u1")).changedPaths, ["mine.txt", "pending.txt"]);
});

test("#1573: undoing another unit's integrated work after merging its branch shows up in the review", () => {
  const { p, ops } = freshOps("i1573-undo");
  const first = ops.prepareUnit(unit("u1"));
  const second = ops.prepareUnit(unit("u2"));
  commitIn(first.workspace, "theirs.txt", "u1\n");
  git(p.integrationWorktree, [...AS_N, "merge", "-q", "--no-ff", "--no-edit", first.branch]);
  git(second.workspace, ["merge", "-q", "--ff-only", first.branch]);
  git(second.workspace, ["rm", "-q", "theirs.txt"]);
  git(second.workspace, [...AS_N, "commit", "-qm", "undo"]);
  assert.deepEqual(ops.reviewCandidate(ops.freezeCandidate("u2")).changedPaths, ["theirs.txt"]);
});

test("#1573: a history with no single merge base is refused with the way forward", () => {
  const { p, ops } = freshOps("i1573-crisscross");
  const prep = ops.prepareUnit(unit("u1"));
  commitIn(p.integrationWorktree, "a.txt", "a\n");
  const theirs = ops.currentTip();
  commitIn(prep.workspace, "b.txt", "b\n");
  const mine = git(prep.workspace, ["rev-parse", "HEAD"]);
  git(prep.workspace, [...AS_N, "merge", "-q", "--no-edit", theirs]);
  git(p.integrationWorktree, [...AS_N, "merge", "-q", "--no-edit", mine]);
  assert.throws(() => ops.freezeCandidate("u1"), /more than one common starting point.*rerun the unit from the current integration tip/);
});
test("DR221 D443: a checkout switched to another branch while integration is under way moves neither branch and returns no receipt", async () => {
  const { root, p, ops } = freshOps("dr221-late-switch");
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  git(root, ["branch", "sibling", p.integrationBranch]);
  const internals = ops as unknown as { inIntegration(args: string[]): unknown };
  const run = internals.inIntegration.bind(ops);
  let switched = false;
  internals.inIntegration = (args) => {
    // Just after the status read the checkout is clean, but it now stands on a sibling branch.
    const out = run(args);
    if (args[0] === "status" && !switched) {
      switched = true;
      git(p.integrationWorktree, ["checkout", "-q", "sibling"]);
    }
    return out;
  };
  const before = git(root, ["rev-parse", p.integrationBranch]);
  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(switched, true);
  assert.equal(result.kind, "failed");
  assert.equal(git(root, ["rev-parse", p.integrationBranch]), before, "the intended branch did not move");
  assert.equal(git(root, ["rev-parse", "sibling"]), before, "the sibling did not move");
  assert.equal(fs.existsSync(path.join(p.integrationWorktree, "u1.txt")), false);
});

test("DR221 D442: a missing checkout is not recreated from a branch that lost the base commit", () => {
  const root = repo();
  fs.writeFileSync(path.join(root, "later.txt"), "later\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "later"]);
  const p = plan(root, "dr221-repair");
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  git(root, ["worktree", "remove", "--force", p.integrationWorktree]);
  git(root, ["branch", "-f", p.integrationBranch, `${p.baseCommit}~1`]);
  assert.throws(() => ensureIntegrationWorktree(p, state), /base commit/);
  assert.equal(fs.existsSync(p.integrationWorktree), false, "nothing was recreated");
});

test("DR221 D443: a merge that lands on another branch than the integration branch returns no receipt", async () => {
  const { root, p, ops } = freshOps("dr221-landed-elsewhere");
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  git(root, ["branch", "sibling", p.integrationBranch]);
  const internals = ops as unknown as { inIntegration(args: string[]): unknown };
  const run = internals.inIntegration.bind(ops);
  internals.inIntegration = (args) => {
    // After every earlier check, at the instant of the write, the checkout is on the sibling.
    // Git itself refuses to switch now (next test), so this writes HEAD the way a lock-ignoring tool would.
    if (args.includes("--ff-only")) fs.writeFileSync(head, "ref: refs/heads/sibling\n");
    return run(args);
  };
  const head = path.join(git(p.integrationWorktree, ["rev-parse", "--absolute-git-dir"]), "HEAD");
  const before = git(root, ["rev-parse", p.integrationBranch]);
  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(result.kind, "failed");
  if (result.kind === "failed") assert.match(result.reason, /not on the integration branch|did not advance/);
  assert.equal(git(root, ["rev-parse", "sibling"]), before, "the sibling did not move");
});

for (const verified of [false, true]) {
  test(`DR221 D442: a switch just before the write is refused, so only the integration branch moves (${verified ? "with" : "without"} verifiers)`, async () => {
    const { root, p, state, ops } = freshOps(`dr221-write-switch-${verified}`);
    if (verified) state.integrationVerifiers = ["true"];
    const prep = ops.prepareUnit(unit("u1"));
    fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
    git(root, ["branch", "sibling", p.integrationBranch]);
    const internals = ops as unknown as { inIntegration(args: string[]): unknown };
    const run = internals.inIntegration.bind(ops);
    const refusals: string[] = [];
    internals.inIntegration = (args) => {
      if (args.includes("--ff-only")) {
        for (const command of [["checkout", "-q", "sibling"], ["symbolic-ref", "HEAD", "refs/heads/sibling"]]) {
          try { git(p.integrationWorktree, command); } catch (error) { refusals.push(String(error)); }
        }
      }
      return run(args);
    };
    const before = git(root, ["rev-parse", p.integrationBranch]);
    const result = await ops.integrate(unit("u1"), completed());
    assert.equal(refusals.length, 2, "Git refused both ways of switching");
    assert.equal(result.kind, "integrated");
    assert.equal(git(root, ["rev-parse", "sibling"]), before, "the sibling did not move");
    assert.notEqual(git(root, ["rev-parse", p.integrationBranch]), before);
    assert.equal(git(p.integrationWorktree, ["symbolic-ref", "HEAD"]), `refs/heads/${p.integrationBranch}`);
    assert.equal(git(p.integrationWorktree, ["status", "--porcelain"]), "");
  });
}

test("DR221 D442: a lock left by a dead Nexus process is taken over; anyone else's stops the merge and is named", async () => {
  const { p, ops } = freshOps("dr221-locks");
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  const lock = path.join(git(p.integrationWorktree, ["rev-parse", "--absolute-git-dir"]), "HEAD.lock");
  fs.writeFileSync(lock, "");
  const tip = ops.currentTip();
  const refused = await ops.integrate(unit("u1"), completed());
  assert.equal(refused.kind, "failed");
  if (refused.kind === "failed") assert.ok(refused.reason.includes(lock) && /Retry/.test(refused.reason), refused.reason);
  assert.equal(ops.currentTip(), tip);
  assert.equal(fs.existsSync(lock), true, "a lock Nexus did not write is left alone");
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  fs.writeFileSync(lock, `nexus publish pid ${gone}\n`);
  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(result.kind, "integrated");
  assert.equal(fs.existsSync(lock), false);
});

test("DR223: a merge Git refuses without any conflicted path reports the cause, not a conflict", async () => {
  const { root, ops } = freshOps("dr223-unsigned");
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  git(root, ["config", "merge.verifySignatures", "true"]);
  const tip = ops.currentTip();
  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(result.kind, "failed");
  if (result.kind === "failed") assert.match(result.reason, /without unmerged index entries.*signature/is);
  assert.equal(ops.currentTip(), tip);
});

test("DR222 D443: restarting a unit whose checkout was switched keeps that checkout's files and says what to do", () => {
  const { root, ops } = freshOps("dr222-restart-switched");
  const prep = ops.prepareUnit(unit("u1"));
  git(prep.workspace, ["checkout", "-q", "-b", "someone-else"]);
  const note = path.join(prep.workspace, "note.txt");
  fs.writeFileSync(note, "keep me\n");
  assert.throws(() => ops.prepareUnit(unit("u1"), { restart: true }), /not on its recorded branch.*check that branch out there again/);
  assert.equal(fs.readFileSync(note, "utf8"), "keep me\n");
  assert.ok(git(root, ["rev-parse", "--verify", `refs/heads/${prep.branch}`]), "the recorded branch is kept too");
});

test("DR223: an edit that only a clean filter reveals keeps the worktree, and the reason says so", () => {
  const { root, ops } = freshOps("dr223-filter");
  const rot13 = "tr a-zA-Z n-za-mN-ZA-M";
  git(root, ["config", "filter.fixture.clean", rot13]);
  git(root, ["config", "filter.fixture.smudge", rot13]);
  for (const dispose of ["disposeUnit", "disposeAllUnits"] as const) {
    const id = dispose.toLowerCase();
    const prep = ops.prepareUnit(unit(id));
    fs.writeFileSync(path.join(prep.workspace, ".gitattributes"), "*.txt filter=fixture\n");
    fs.writeFileSync(path.join(prep.workspace, "file.txt"), "hello\n");
    git(prep.workspace, ["add", "."]);
    git(prep.workspace, ["commit", "-qm", "filtered"]);
    // The stored blob is the encoded text: an edit to exactly those bytes looks unchanged when no filter runs.
    fs.writeFileSync(path.join(prep.workspace, "file.txt"), "uryyb\n");
    assert.match(git(prep.workspace, ["status", "--porcelain"]), /file\.txt/);
    const [kept] = ops.preservedWorktrees([id]);
    assert.match(kept?.detail ?? "", /'fixture' filter applies to file\.txt.*git worktree remove/);
    if (dispose === "disposeUnit") ops.disposeUnit(id);
    else ops.disposeAllUnits();
    assert.equal(fs.readFileSync(path.join(prep.workspace, "file.txt"), "utf8"), "uryyb\n");
  }
});

test("DR222 D443: a recorded unit path that now holds another repository's checkout of the same branch is not reused", () => {
  const { root, ops } = freshOps("dr222-foreign");
  const prep = ops.prepareUnit(unit("u1"));
  const other = repo();
  fs.renameSync(prep.workspace, `${prep.workspace}.moved`);
  git(other, ["worktree", "add", "-q", "-b", prep.branch, prep.workspace]); // a genuine linked checkout of another repository, same branch name
  assert.notEqual(
    fs.realpathSync(git(prep.workspace, ["rev-parse", "--path-format=absolute", "--git-common-dir"])),
    fs.realpathSync(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])),
    "the stand-in really belongs to another repository",
  );
  assert.throws(() => ops.prepareUnit(unit("u1")), /not a linked checkout of the operation's repository/);
});

test("DR223 D446: inherited squash merge options cannot turn a fast-forward into a receipt for work that is not on the branch", async () => {
  const { root, p, ops } = freshOps("dr223-squash");
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  git(root, ["config", `branch.${p.integrationBranch}.mergeOptions`, "--squash"]);
  const before = git(root, ["rev-parse", p.integrationBranch]);
  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(result.kind, "integrated");
  if (result.kind === "integrated") {
    assert.notEqual(result.receipt.integratedCommit, before);
    assert.deepEqual(result.receipt.files, ["u1.txt"]);
  }
  assert.notEqual(git(root, ["rev-parse", p.integrationBranch]), before, "the branch holds the unit's commit");
  assert.equal(git(p.integrationWorktree, ["status", "--porcelain"]), "", "nothing is left staged");
  assert.equal(fs.readFileSync(path.join(p.integrationWorktree, "u1.txt"), "utf8"), "one\n");
});

test("DR223 D446: a squash setting is still refused as a receipt if Git ignores the explicit option", async () => {
  const { root, p, ops } = freshOps("dr223-squash-guard");
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  const internals = ops as unknown as { inIntegration(args: string[]): unknown };
  const run = internals.inIntegration.bind(ops);
  internals.inIntegration = (args) => {
    // Simulates a merge Git calls successful that moved nothing: the unit's file is only staged.
    if (args.includes("--ff-only")) {
      const rest = args.filter((a) => a !== "--ff-only" && a !== "--no-squash");
      return run([...rest.slice(0, rest.indexOf("merge") + 1), "--squash", ...rest.slice(rest.indexOf("merge") + 1)]);
    }
    return run(args);
  };
  const before = git(root, ["rev-parse", p.integrationBranch]);
  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(result.kind, "failed");
  assert.equal(git(root, ["rev-parse", p.integrationBranch]), before);
});

test("a merge that stops after writing some files says which files are left in the integration worktree", async () => {
  const { root, p, ops } = freshOps("partial-merge");
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  const internals = ops as unknown as { inIntegration(args: string[]): unknown };
  const run = internals.inIntegration.bind(ops);
  internals.inIntegration = (args) => {
    if (!args.includes("--ff-only")) return run(args);
    fs.writeFileSync(path.join(p.integrationWorktree, "u1.txt"), "one\n");
    return { ok: false, stdout: "", stderr: "error: unable to create file u2.txt: Permission denied" };
  };
  const before = git(root, ["rev-parse", p.integrationBranch]);
  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(result.kind, "failed");
  assert.match((result as { reason: string }).reason, /Permission denied[\s\S]*partly written files[\s\S]*u1\.txt/);
  assert.equal(git(root, ["rev-parse", p.integrationBranch]), before);
});

test("DR223 D446: the integration branch must reach exactly the prepared commit, not merely move", async () => {
  const { root, p, ops } = freshOps("dr223-exact");
  const prep = ops.prepareUnit(unit("u1"));
  fs.writeFileSync(path.join(prep.workspace, "u1.txt"), "one\n");
  const internals = ops as unknown as { inIntegration(args: string[]): unknown };
  const run = internals.inIntegration.bind(ops);
  internals.inIntegration = (args) => {
    const at = args.indexOf("--ff-only");
    if (at < 0) return run(args);
    // Git is asked to advance to a different (empty) child of the tip than the one prepared.
    const tip = git(p.integrationWorktree, ["rev-parse", "HEAD"]);
    const other = git(p.integrationWorktree, ["-c", "user.name=N", "-c", "user.email=n@l", "commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "other"]);
    return run([...args.slice(0, -1), other]);
  };
  const before = git(root, ["rev-parse", p.integrationBranch]);
  const result = await ops.integrate(unit("u1"), completed());
  assert.equal(result.kind, "failed");
  assert.equal(fs.existsSync(path.join(p.integrationWorktree, "u1.txt")), false);
  void before;
});

test("D459: a pre-existing registered attempt worktree and untracked note survive check setup refusal", async () => {
  const root = repo();
  const p = plan(root, "candidate-check-owned-path");
  const state = newOperationGitState(p);
  ensureIntegrationWorktree(p, state);
  const ops = new OperationGit(p, state);
  const prepared = ops.prepareUnit(unit("u-check"));
  fs.writeFileSync(path.join(prepared.workspace, "checked.txt"), "candidate\n");
  const candidate = ops.freezeCandidate("u-check");
  const runId = "7f79a1d2-0a39-4d3c-9b02-71b6dbb10db8";
  const existing = path.join(p.baseDir, "quality-checks", runId);
  fs.mkdirSync(path.dirname(existing), { recursive: true });
  git(root, ["worktree", "add", "--detach", existing, p.baseCommit]);
  fs.writeFileSync(path.join(existing, "operator-note.txt"), "preserve me\n");
  const ref = git(root, ["rev-parse", "HEAD"]);
  const registrations = git(root, ["worktree", "list", "--porcelain"]);
  const pending: QualityCheckRun = {
    runId, checkId: "candidate-file", required: true, applicability: "APPLICABLE",
    command: "test -f checked.txt", workingDirectory: ".", configurationSha256: "a".repeat(64),
    tool: "nexus-verifier-shell", toolVersion: process.version, startedAt: new Date().toISOString(), outcome: "PENDING",
  };

  const result = await ops.runFrozenCandidateCheck(pending, candidate, {
    id: "candidate-file", purpose: "candidate is present", command: "test -f checked.txt", requirement: "required", cwd: ".", timeoutMs: 10_000,
  });
  assert.equal(result.outcome, "ERROR");
  assert.match(result.failureReason ?? "", /path already exists/);
  assert.equal(fs.readFileSync(path.join(existing, "operator-note.txt"), "utf8"), "preserve me\n");
  assert.equal(git(existing, ["rev-parse", "HEAD"]), p.baseCommit);
  assert.equal(git(root, ["rev-parse", "HEAD"]), ref);
  assert.equal(git(root, ["worktree", "list", "--porcelain"]), registrations);
});

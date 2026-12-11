import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { evaluateSecurityReviewGate, isSecuritySensitivePath, runSecurityReviewGate } from "../../scripts/check_security_review_gate.mjs";

const headSha = "0123456789abcdef0123456789abcdef01234567";
const baseSha = "a".repeat(40);
const coderabbit = {
  name: "CodeRabbit",
  head_sha: headSha,
  status: "completed",
  conclusion: "success",
  app: { id: 347564, slug: "coderabbitai" },
};

test("the gate uses only the trusted base checker and fails closed when it is absent", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/security-review-gate.yml", import.meta.url), "utf8");
  const command = workflow.match(/^        run: (.+)$/m)?.[1];
  assert.equal(command, "node scripts/check_security_review_gate.mjs");
  const fixture = mkdtempSync(path.join(os.tmpdir(), "nexus-review-gate-"));
  const base = path.join(fixture, "scripts", "check_security_review_gate.mjs");
  try {
    const run = () => spawnSync("bash", ["-eu", "-c", command], { cwd: fixture, encoding: "utf8", env: { ...process.env, HOME: fixture } });
    mkdirSync(path.dirname(base));
    writeFileSync(base, 'console.log("base")');
    assert.equal(run().stdout.trim(), "base");
    rmSync(base);
    assert.notEqual(run().status, 0);
    assert.match(workflow, /^  pull_request_target:/m);
    assert.match(workflow, /^  pull_request_review:/m);
    assert.doesNotMatch(workflow, /^  pull_request:/m);
    const refs = [...workflow.matchAll(/^          ref: (.+)$/gm)].map((match) => match[1]);
    assert.deepEqual(refs, ["${{ github.event.pull_request.base.sha }}"]);
    assert.equal([...workflow.matchAll(/persist-credentials: false/g)].length, refs.length);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

test("late CodeRabbit completion rechecks the original gate on the reviewed head", () => {
  const refresh = readFileSync(new URL("../../.github/workflows/security-review-refresh.yml", import.meta.url), "utf8");
  assert.match(refresh, /^  status:/m);
  assert.match(refresh, /check_run:\s+types: \[completed\]/);
  assert.match(refresh, /github\.event\.check_run\.head_sha \|\| github\.event\.sha/);
  assert.match(refresh, /github\.event\.check_run\.app\.id == 347564/);
  assert.match(refresh, /github\.event\.context == 'CodeRabbit'/);
  assert.doesNotMatch(refresh, /pull_request_review:|pull_request:|actions\/checkout/);
  const script = refresh.match(/        run: \|\n([\s\S]+)$/)?.[1];
  assert.ok(script);
  const fixture = mkdtempSync(path.join(os.tmpdir(), "nexus-gate-refresh-"));
  try {
    // Stand in for the GitHub API, verifying the original PR run selector and rerun request.
    const gh = path.join(fixture, "gh");
    writeFileSync(gh, `#!/bin/sh
case "$1 $2" in
  "api repos/owner/repo/actions/workflows/security-review-gate.yml/runs")
    case " $* " in *" event=pull_request_target "*" head_sha=$REVIEW_HEAD "*) echo 42;; *) exit 2;; esac;;
  "api repos/owner/repo/actions/runs/42") echo "$PREVIOUS_RESULT";;
  "api repos/owner/repo/actions/runs/42/rerun-failed-jobs") test "$3 $4" = "--method POST" && echo reran;;
  *) exit 2;;
esac\n`, { mode: 0o700 });
    const run = (previous) => spawnSync("bash", ["-eu", "-o", "pipefail", "-c", script], {
      cwd: fixture, encoding: "utf8", env: { ...process.env, HOME: fixture, PATH: `${fixture}:${process.env.PATH}`,
        GH_REPO: "owner/repo", REVIEW_HEAD: headSha, PREVIOUS_RESULT: previous },
    });
    const failed = run("failure");
    assert.equal(failed.status, 0, failed.stderr);
    assert.match(failed.stdout, /reran/);
    const passed = run("success");
    assert.equal(passed.status, 0, passed.stderr);
    assert.doesNotMatch(passed.stdout, /reran/);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

test("marks the v1.4.0 security-sensitive paths", () => {
  for (const path of [
    "cli/src/sandbox.ts",
    "cli/src/sandbox_profile.ts",
    "cli/src/worktrunk/merge.ts",
    "core/src/file_ops.rs",
    ".github/CODEOWNERS",
    ".github/workflows/release.yml",
    ".github/workflows/npm-publish.yml",
    ".github/workflows/security-review-gate.yml",
    ".github/workflows/lane-check.yml",
    "scripts/check_security_review_gate.mjs",
    "cli/test/security_review_gate.test.mjs",
    ".github/workflows/ci.yml",
    "scripts/check_npm_publish_guard.mjs",
    "cli/scripts/check-publish-guard.mjs",
  ]) assert.equal(isSecuritySensitivePath(path), true, path);
  for (const path of ["README.md", "cli/src/client.ts", "cli/test/security_review_gate unrelated.mjs"]) {
    assert.equal(isSecuritySensitivePath(path), false, path);
  }
});

test("treats both the old and new paths of a rename as security-sensitive", () => {
  const renamedOut = evaluateSecurityReviewGate({
    changedFiles: [{ filename: "README.md", previous_filename: "core/src/file_ops.rs" }],
    headSha,
  });
  assert.equal(renamedOut.passed, false);
  assert.deepEqual(renamedOut.sensitiveFiles, ["README.md", "core/src/file_ops.rs"]);

  const renamedIn = evaluateSecurityReviewGate({
    changedFiles: [{ filename: "cli/src/sandbox.ts", previous_filename: "README.md" }],
    headSha,
  });
  assert.deepEqual(renamedIn.sensitiveFiles, ["cli/src/sandbox.ts", "README.md"]);
});

test("lets non-sensitive changes pass without a CodeRabbit review", () => {
  assert.deepEqual(
    evaluateSecurityReviewGate({ changedFiles: ["README.md"], headSha }),
    { passed: true, reason: "no security-sensitive paths changed", sensitiveFiles: [] },
  );
});

test("accepts a completed CodeRabbit check for the exact pull request head", () => {
  const withEvidence = { ...coderabbit, output: { title: "Review completed", summary: "Reviewed changed files." } };
  assert.deepEqual(
    evaluateSecurityReviewGate({ changedFiles: ["core/src/file_ops.rs"], headSha, checkRuns: [withEvidence] }),
    { passed: true, reason: "CodeRabbit completed a review of the current head", sensitiveFiles: ["core/src/file_ops.rs"] },
  );
});

test("does not accept a successful check with no review output", () => {
  const result = evaluateSecurityReviewGate({ changedFiles: ["core/src/file_ops.rs"], headSha, checkRuns: [coderabbit] });
  assert.equal(result.passed, false);
});

test("does not accept a successful CodeRabbit check that says no files were reviewed", () => {
  const result = evaluateSecurityReviewGate({
    changedFiles: ["core/src/file_ops.rs"],
    headSha,
    checkRuns: [{ ...coderabbit, output: { summary: "No files to review." } }],
  });
  assert.equal(result.passed, false);
  assert.match(result.reason, /actual CodeRabbit review/i);
});

test("accepts nonempty CodeRabbit review text when title and summary are blank", () => {
  const withTextEvidence = { ...coderabbit, output: { title: "", summary: "", text: "Reviewed the current changes." } };
  assert.equal(evaluateSecurityReviewGate({
    changedFiles: ["core/src/file_ops.rs"], headSha, checkRuns: [withTextEvidence],
  }).passed, true);
});

test("uses the latest CodeRabbit check even when an older check succeeded", () => {
  const olderSuccess = { ...coderabbit, output: { title: "Review completed", summary: "Reviewed." }, completed_at: "2026-01-01T00:00:00Z" };
  const latestFailure = { ...coderabbit, conclusion: "failure", output: { title: "Review failed" }, completed_at: "2026-01-02T00:00:00Z" };
  assert.equal(evaluateSecurityReviewGate({ changedFiles: ["core/src/file_ops.rs"], headSha, checkRuns: [olderSuccess, latestFailure] }).passed, false);
});

test("uses the latest CodeRabbit status before validating success", () => {
  const olderSuccess = { context: "CodeRabbit", state: "success", description: "Review completed", avatar_url: "https://avatars.githubusercontent.com/in/347564?v=4", updated_at: "2026-01-01T00:00:00Z" };
  const latestFailure = { ...olderSuccess, state: "failure", description: "Review failed", updated_at: "2026-01-02T00:00:00Z" };
  assert.equal(evaluateSecurityReviewGate({ changedFiles: ["core/src/file_ops.rs"], headSha, statuses: [olderSuccess, latestFailure] }).passed, false);
});

test("does not accept an older CodeRabbit status after a newer status from another identity", () => {
  const oldStatus = {
    context: "CodeRabbit", state: "success", description: "Review completed",
    avatar_url: "https://avatars.githubusercontent.com/in/347564?v=4",
    creator: { login: "coderabbitai[bot]" }, updated_at: "2026-01-01T00:00:00Z",
  };
  const latestImpostor = {
    ...oldStatus,
    creator: { login: "attacker" },
    avatar_url: "https://avatars.githubusercontent.com/u/1?v=4",
    updated_at: "2026-01-02T00:00:00Z",
  };
  assert.equal(evaluateSecurityReviewGate({
    changedFiles: ["core/src/file_ops.rs"], headSha, statuses: [oldStatus, latestImpostor],
  }).passed, false);
});

test("does not accept a CodeRabbit status whose avatar path only starts with the app ID", () => {
  const status = {
    context: "CodeRabbit", state: "success", description: "Review completed",
    avatar_url: "https://avatars.githubusercontent.com/in/347564999?v=4",
  };
  assert.equal(evaluateSecurityReviewGate({
    changedFiles: ["core/src/file_ops.rs"], headSha, statuses: [status],
  }).passed, false);
});

test("requires pull request event head to match the API head", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url) => {
    const value = String(url);
    if (value.endsWith("/pulls/42")) return Response.json({ head: { sha: headSha }, base: { sha: baseSha }, changed_files: 1 });
    throw new Error(`unexpected request ${url}`);
  };
  await assert.rejects(() => runSecurityReviewGate({
    event: { pull_request: { number: 42, head: { sha: "f".repeat(40) } } },
    apiUrl: "https://api.test", repository: "owner/repo", token: "test-token",
  }), /head.*mismatch/i);
});

test("uses a base/head-pinned comparison and rejects a PR head change during reads", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let pullReads = 0;
  const requests = [];
  globalThis.fetch = async (url) => {
    const value = String(url);
    requests.push(value);
    if (value.endsWith("/pulls/42")) {
      pullReads += 1;
      return Response.json({
        head: { sha: pullReads === 1 ? headSha : "f".repeat(40) },
        base: { sha: baseSha }, changed_files: 1, commits: 1,
      });
    }
    if (value.includes(`/compare/${baseSha}...${headSha}?`)) {
      return Response.json({ files: [{ filename: "core/src/file_ops.rs" }], commits: [{ sha: headSha }], total_commits: 1 });
    }
    if (value.includes(`/commits/${headSha}/statuses?`)) return Response.json([]);
    if (value.includes(`/commits/${headSha}/check-runs?`)) return Response.json({ check_runs: [] });
    if (value.includes("/pulls/42/reviews?")) return Response.json([]);
    throw new Error(`unexpected request ${url}`);
  };

  await assert.rejects(() => runSecurityReviewGate({
    event: { pull_request: { number: 42, head: { sha: headSha } } },
    apiUrl: "https://api.test", repository: "owner/repo", token: "test-token",
  }), /PR head changed while it was being read/i);
  assert.ok(requests.some((url) => url.includes(`/compare/${baseSha}...${headSha}?`)));
  assert.ok(!requests.some((url) => url.includes("/pulls/42/files")));
  assert.equal(pullReads, 2);
});

test("fails closed when the changed-file count exceeds GitHub comparison coverage", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/pulls/42")) return Response.json({
      head: { sha: headSha }, base: { sha: "a".repeat(40) }, changed_files: 301, commits: 1,
    });
    if (String(url).includes(`/commits/${headSha}/statuses?`)) return Response.json([]);
    if (String(url).includes(`/commits/${headSha}/check-runs?`)) return Response.json({ check_runs: [] });
    if (String(url).includes("/pulls/42/reviews?")) return Response.json([]);
    throw new Error(`unexpected request ${url}`);
  };
  await assert.rejects(() => runSecurityReviewGate({
    event: { pull_request: { number: 42, head: { sha: headSha } } },
    apiUrl: "https://api.test", repository: "owner/repo", token: "test-token",
  }), /301 changed files exceeds the 300/i);
});

test("requires the workflow head binding to match the event head", async () => {
  await assert.rejects(() => runSecurityReviewGate({
    event: { pull_request: { number: 42, head: { sha: headSha } } },
    expectedHeadSha: "f".repeat(40),
    apiUrl: "https://api.test", repository: "owner/repo", token: "test-token",
  }), /workflow head mismatch/i);
});

test("does not accept a successful CodeRabbit check whose output says review skipped", () => {
  const skipped = {
    context: "CodeRabbit",
    state: "success",
    description: "Review skipped: reviews are disabled for this base branch",
    avatar_url: "https://avatars.githubusercontent.com/in/347564?v=4",
  };
  const result = evaluateSecurityReviewGate({ changedFiles: ["cli/src/sandbox.ts"], headSha, statuses: [skipped] });
  assert.equal(result.passed, false);
  assert.match(result.reason, /actual CodeRabbit review/i);
});

test("does not accept a successful check run whose output says review skipped", () => {
  const skippedCheck = {
    ...coderabbit,
    conclusion: "success",
    output: { title: "Review skipped", summary: "Review skipped: disabled on this base branch." },
  };
  const result = evaluateSecurityReviewGate({ changedFiles: ["core/src/file_ops.rs"], headSha, checkRuns: [skippedCheck] });
  assert.equal(result.passed, false);
  assert.match(result.reason, /actual CodeRabbit review/i);
});

test("does not accept a rate-limited CodeRabbit check as review evidence", () => {
  const result = evaluateSecurityReviewGate({
    changedFiles: ["core/src/file_ops.rs"],
    headSha,
    checkRuns: [{ ...coderabbit, output: { title: "Review rate limited" } }],
    statuses: [{
      context: "CodeRabbit",
      state: "success",
      description: "Review rate limited",
      avatar_url: "https://avatars.githubusercontent.com/in/347564?v=4",
    }],
  });
  assert.equal(result.passed, false);
  assert.match(result.reason, /actual CodeRabbit review/i);
});

test("accepts the repository owner's exact-head approval when CodeRabbit is disabled for the base branch", () => {
  const ownerApproval = {
    commit_id: headSha,
    user: { login: "nexus-owner" },
    state: "APPROVED",
    body: "",
    submitted_at: "2026-12-11T20:00:00Z",
  };
  const disabledStatus = {
    context: "CodeRabbit",
    state: "success",
    description: "Review skipped: reviews are disabled for this base branch",
    avatar_url: "https://avatars.githubusercontent.com/in/347564?v=4",
    creator: { login: "coderabbitai[bot]" },
  };
  const result = evaluateSecurityReviewGate({
    changedFiles: ["core/src/file_ops.rs"],
    headSha,
    baseRefName: "release/v1.4.0",
    repositoryOwner: "nexus-owner",
    statuses: [disabledStatus],
    reviews: [ownerApproval],
  });
  assert.equal(result.passed, true);
  assert.match(result.reason, /repository owner.*approved.*current head.*CodeRabbit.*unavailable/i);
});

test("accepts the repository owner's exact-head approval when CodeRabbit is rate limited", () => {
  const ownerApproval = {
    commit_id: headSha,
    user: { login: "nexus-owner" },
    state: "APPROVED",
    body: "Approved after review.",
    submitted_at: "2026-12-11T20:00:00Z",
  };
  const rateLimitedCheck = {
    ...coderabbit,
    output: { title: "Review rate limited", summary: "Review rate limited" },
  };
  const result = evaluateSecurityReviewGate({
    changedFiles: ["cli/src/sandbox.ts"],
    headSha,
    baseRefName: "release/v1.4.0",
    repositoryOwner: "nexus-owner",
    checkRuns: [rateLimitedCheck],
    reviews: [ownerApproval],
  });
  assert.equal(result.passed, true);
  assert.match(result.reason, /repository owner.*approved.*current head.*CodeRabbit.*unavailable/i);
});

test("owner approval is not a fallback without explicit CodeRabbit rate-limit or disabled evidence", () => {
  const result = evaluateSecurityReviewGate({
    changedFiles: ["core/src/file_ops.rs"],
    headSha,
    repositoryOwner: "nexus-owner",
    reviews: [{ commit_id: headSha, user: { login: "nexus-owner" }, state: "APPROVED" }],
  });
  assert.equal(result.passed, false);
  assert.match(result.reason, /actual CodeRabbit review/i);
});

test("owner fallback does not apply outside release branches", () => {
  const result = evaluateSecurityReviewGate({
    changedFiles: ["core/src/file_ops.rs"],
    headSha,
    baseRefName: "main",
    repositoryOwner: "nexus-owner",
    statuses: [{
      context: "CodeRabbit",
      state: "success",
      description: "Review skipped: reviews are disabled for this base branch",
      avatar_url: "https://avatars.githubusercontent.com/in/347564?v=4",
    }],
    reviews: [{ commit_id: headSha, user: { login: "nexus-owner" }, state: "APPROVED" }],
  });
  assert.equal(result.passed, false);
  assert.match(result.reason, /actual CodeRabbit review/i);
});

test("owner fallback rejects non-owner, stale-head, and superseded approvals", () => {
  const disabledStatus = {
    context: "CodeRabbit",
    state: "success",
    description: "Review skipped: reviews are disabled for this base branch",
    avatar_url: "https://avatars.githubusercontent.com/in/347564?v=4",
  };
  const approvals = [
    { commit_id: headSha, user: { login: "other-maintainer" }, state: "APPROVED", submitted_at: "2026-12-11T20:00:00Z" },
    { commit_id: "f".repeat(40), user: { login: "nexus-owner" }, state: "APPROVED", submitted_at: "2026-12-11T20:00:00Z" },
    { commit_id: headSha, user: { login: "nexus-owner" }, state: "APPROVED", submitted_at: "2026-12-11T20:00:00Z" },
    { commit_id: headSha, user: { login: "nexus-owner" }, state: "COMMENTED", submitted_at: "2026-12-11T20:01:00Z" },
  ];
  const result = evaluateSecurityReviewGate({
    changedFiles: ["core/src/file_ops.rs"],
    headSha,
    repositoryOwner: "nexus-owner",
    statuses: [disabledStatus],
    reviews: approvals,
  });
  assert.equal(result.passed, false);
  assert.match(result.reason, /actual CodeRabbit review/i);
});

test("loads the repository owner and accepts that owner's approval for the API-reported head", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url) => {
    const value = String(url);
    if (value.endsWith("/pulls/42")) return Response.json({ head: { sha: headSha }, base: { sha: baseSha, ref: "release/v1.4.0" }, changed_files: 1 });
    if (value.includes(`/compare/${baseSha}...${headSha}?`)) return Response.json({ files: [{ filename: "core/src/file_ops.rs" }] });
    if (value.includes(`/commits/${headSha}/statuses?`)) return Response.json([{
      context: "CodeRabbit",
      state: "success",
      description: "Review rate limited",
      avatar_url: "https://avatars.githubusercontent.com/in/347564?v=4",
    }]);
    if (value.includes(`/commits/${headSha}/check-runs?`)) return Response.json({ check_runs: [] });
    if (value.includes("/pulls/42/reviews?")) return Response.json([{
      commit_id: headSha,
      user: { login: "nexus-owner" },
      state: "APPROVED",
      body: "",
      submitted_at: "2026-12-11T20:00:00Z",
    }]);
    throw new Error(`unexpected request ${url}`);
  };

  const result = await runSecurityReviewGate({
    event: { pull_request: { number: 42, head: { sha: headSha } } },
    apiUrl: "https://api.test",
    repository: "nexus-owner/example-repo",
    token: "test-token",
  });
  assert.equal(result.passed, true);
  assert.match(result.reason, /repository owner.*approved.*current head.*CodeRabbit.*unavailable/i);
});

test("does not accept a CodeRabbit review from an earlier head", () => {
  const stale = { ...coderabbit, head_sha: "f".repeat(40) };
  const result = evaluateSecurityReviewGate({ changedFiles: ["core/src/file_ops.rs"], headSha, checkRuns: [stale] });
  assert.equal(result.passed, false);
  assert.match(result.reason, /actual CodeRabbit review/i);
});

test("does not accept a same-name check from another GitHub app", () => {
  const impostor = { ...coderabbit, app: { id: 1, slug: "github-actions" } };
  const result = evaluateSecurityReviewGate({ changedFiles: ["core/src/file_ops.rs"], headSha, checkRuns: [impostor] });
  assert.equal(result.passed, false);
  assert.match(result.reason, /actual CodeRabbit review/i);
});

test("accepts a positive CodeRabbit commit status for the exact head", () => {
  const status = {
    context: "CodeRabbit",
    state: "success",
    description: "Review finished.",
    avatar_url: "https://avatars.githubusercontent.com/in/347564?v=4",
    creator: null,
  };
  assert.equal(
    evaluateSecurityReviewGate({ changedFiles: ["core/src/file_ops.rs"], headSha, statuses: [status] }).passed,
    true,
  );
});

test("accepts a submitted CodeRabbit review on the exact head", () => {
  const review = {
    commit_id: headSha,
    user: { login: "coderabbitai[bot]" },
    state: "COMMENTED",
    body: "CodeRabbit reviewed the changed files.",
  };
  assert.equal(
    evaluateSecurityReviewGate({ changedFiles: ["core/src/file_ops.rs"], headSha, reviews: [review] }).passed,
    true,
  );
});

test("does not accept an older CodeRabbit review after the latest one was dismissed", () => {
  const olderReview = {
    commit_id: headSha, user: { login: "coderabbitai[bot]" }, state: "COMMENTED",
    body: "Reviewed the changed files.", submitted_at: "2026-01-01T00:00:00Z",
  };
  const latestDismissed = { ...olderReview, state: "DISMISSED", body: "", submitted_at: "2026-01-02T00:00:00Z" };
  assert.equal(evaluateSecurityReviewGate({
    changedFiles: ["core/src/file_ops.rs"], headSha, reviews: [olderReview, latestDismissed],
  }).passed, false);
});

test("does not accept an ambiguous successful CodeRabbit commit status", () => {
  const status = {
    context: "CodeRabbit",
    state: "success",
    description: "Review skipped: reviews are disabled for this base branch",
    avatar_url: "https://avatars.githubusercontent.com/in/347564?v=4",
    sha: headSha,
  };
  const result = evaluateSecurityReviewGate({ changedFiles: ["core/src/file_ops.rs"], headSha, statuses: [status] });
  assert.equal(result.passed, false);
});

test("loads review evidence for the API-reported current head SHA", async (t) => {
  const requests = [];
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), authorization: options.headers.authorization });
    if (String(url).endsWith("/pulls/42")) return Response.json({ head: { sha: headSha }, base: { sha: baseSha }, changed_files: 1 });
    if (String(url).includes(`/compare/${baseSha}...${headSha}?`)) return Response.json({ files: [{ filename: "core/src/file_ops.rs" }] });
    if (String(url).includes(`/commits/${headSha}/statuses?`)) {
      return Response.json([{
        context: "CodeRabbit",
        state: "success",
        description: "Review finished.",
        avatar_url: "https://avatars.githubusercontent.com/in/347564?v=4",
        creator: { login: "coderabbitai[bot]" },
      }]);
    }
    if (String(url).includes(`/commits/${headSha}/check-runs?`)) return Response.json({ check_runs: [] });
    if (String(url).includes("/pulls/42/reviews?")) return Response.json([]);
    throw new Error(`unexpected request ${url}`);
  };

  const result = await runSecurityReviewGate({
    event: { pull_request: { number: 42, head: { sha: headSha } } },
    apiUrl: "https://api.test",
    repository: "owner/repo",
    token: "test-token",
  });
  assert.equal(result.passed, true);
  assert.ok(requests.some(({ url }) => url.includes(`/commits/${headSha}/statuses?`)));
  assert.ok(requests.every(({ authorization }) => authorization === "Bearer test-token"));
});

test("paginates check runs and accepts a matching CodeRabbit review on a later page", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const requests = [];
  const firstPage = Array.from({ length: 100 }, (_, index) => ({ name: `other-${index}` }));
  const matchingRun = { ...coderabbit, output: { title: "Review completed", text: "Reviewed changed files." } };
  globalThis.fetch = async (url) => {
    const value = String(url);
    requests.push(value);
    if (value.endsWith("/pulls/42")) return Response.json({ head: { sha: headSha }, base: { sha: baseSha }, changed_files: 1 });
    if (value.includes(`/compare/${baseSha}...${headSha}?`)) return Response.json({ files: [{ filename: "core/src/file_ops.rs" }] });
    if (value.includes(`/commits/${headSha}/statuses?`)) return Response.json([]);
    if (value.includes(`/commits/${headSha}/check-runs?`) && value.includes("&page=1")) {
      return Response.json({ check_runs: firstPage });
    }
    if (value.includes(`/commits/${headSha}/check-runs?`) && value.includes("&page=2")) {
      return Response.json({ check_runs: [matchingRun] });
    }
    if (value.includes("/pulls/42/reviews?")) return Response.json([]);
    throw new Error(`unexpected request ${value}`);
  };

  const result = await runSecurityReviewGate({
    event: { pull_request: { number: 42, head: { sha: headSha } } },
    apiUrl: "https://api.test",
    repository: "owner/repo",
    token: "test-token",
  });
  assert.equal(result.passed, true);
  assert.ok(requests.some((url) => url.includes("page=2")));
});

test("keeps the pull request check open until manual CodeRabbit review is published", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let reviewRequests = 0;
  let sleeps = 0;
  globalThis.fetch = async (url) => {
    const value = String(url);
    if (value.endsWith("/pulls/42")) return Response.json({ head: { sha: headSha }, base: { sha: baseSha }, changed_files: 1 });
    if (value.includes(`/compare/${baseSha}...${headSha}?`)) return Response.json({ files: [{ filename: "core/src/file_ops.rs" }] });
    if (value.includes(`/commits/${headSha}/statuses?`)) return Response.json([]);
    if (value.includes(`/commits/${headSha}/check-runs?`)) return Response.json({ check_runs: [] });
    if (value.includes("/pulls/42/reviews?")) {
      reviewRequests += 1;
      return Response.json(reviewRequests === 1 ? [] : [{
        commit_id: headSha,
        user: { login: "coderabbitai[bot]" },
        state: "COMMENTED",
        body: "CodeRabbit reviewed the current head.",
      }]);
    }
    throw new Error(`unexpected request ${value}`);
  };

  const result = await runSecurityReviewGate({
    event: { pull_request: { number: 42, head: { sha: headSha } } },
    apiUrl: "https://api.test",
    repository: "owner/repo",
    token: "test-token",
    pollAttempts: 2,
    sleep: async () => { sleeps += 1; },
  });
  assert.equal(result.passed, true);
  assert.equal(reviewRequests, 2);
  assert.equal(sleeps, 1);
});

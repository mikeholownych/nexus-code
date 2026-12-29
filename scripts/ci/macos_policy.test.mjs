import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const policyUrl = process.env.NEXUS_MACOS_POLICY
  ? pathToFileURL(path.resolve(process.env.NEXUS_MACOS_POLICY)).href
  : pathToFileURL(path.join(here, "macos_policy.mjs")).href;
const policy = await import(policyUrl);

const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function abandonedEvidence(overrides = {}) {
  return {
    labels: ["macos-15"],
    expectedLabels: ["macos-15"],
    conclusion: "cancelled",
    actionsResult: "abandoned",
    runnerId: 0,
    runnerName: "",
    stepCount: 0,
    started: "",
    annotations: [policy.ACQUISITION_ANNOTATION],
    ...overrides,
  };
}

test("CI-M01 linux preflight must succeed before a Mac is admitted", () => {
  assert.equal(policy.admitMacos("success"), true);
  assert.equal(policy.admitMacos("failure"), false, "CI-M01");
  assert.equal(policy.admitMacos("skipped"), false, "CI-M01");
  assert.equal(policy.admitMacos(""), false, "CI-M01");
});

test("CI-M02 a failed preflight cannot request a Mac runner", () => {
  assert.equal(policy.requestMacos({ preflightResult: "success", workflowCancelled: false }), true);
  assert.equal(policy.requestMacos({ preflightResult: "failure", workflowCancelled: false }), false, "CI-M02");
  assert.equal(policy.requestMacos({ preflightResult: "success", workflowCancelled: true }), false, "CI-M02");
});

test("CI-M03 an executed behavioral failure is never retried", () => {
  const evidence = {
    labels: ["macos-15"],
    conclusion: "failure",
    actionsResult: "failure",
    started: "true",
    stepCount: 17,
    runnerId: 42,
    runnerName: "GitHub Actions 1",
  };
  assert.equal(policy.classifyJob(evidence), policy.STATES.BEHAVIORAL_FAILURE);
  assert.equal(policy.shouldRetry({
    workflowCancelled: false,
    previousResult: "failure",
    started: "",
    preflightResult: "success",
    attempt: 1,
    previousJob: "macos-arm64",
  }), false, "CI-M03");
});

test("CI-M04 a cancelled or superseded run is never retried", () => {
  assert.equal(policy.classifyJob({
    labels: ["macos-15"],
    conclusion: "cancelled",
    started: "",
    stepCount: 0,
    runnerId: 0,
    runnerName: "",
    runConclusion: "cancelled",
    superseded: true,
  }), policy.STATES.SUPERSEDED);
  assert.equal(policy.shouldRetry({
    workflowCancelled: true,
    previousResult: "abandoned",
    started: "",
    classification: policy.STATES.ACQUISITION_ABANDONED,
    preflightResult: "success",
    attempt: 1,
    previousJob: "macos-arm64",
  }), false, "CI-M04");
  assert.equal(policy.shouldRetry({
    workflowCancelled: false,
    previousResult: "cancelled",
    started: "",
    classification: policy.STATES.SUPERSEDED,
    preflightResult: "success",
    attempt: 1,
    previousJob: "macos-arm64",
  }), false, "CI-M04");
});

test("CI-M05 the runner-start marker blocks a retry even if the result looks abandoned", () => {
  assert.equal(policy.shouldRetry({
    workflowCancelled: false,
    previousResult: "abandoned",
    started: "true",
    classification: policy.STATES.ACQUISITION_ABANDONED,
    preflightResult: "success",
    attempt: 1,
    previousJob: "macos-arm64",
  }), false, "CI-M05");
});

test("CI-M06 retry attempts stop at the recorded budget", () => {
  assert.equal(policy.RETRY_BUDGET, 2);
  assert.equal(policy.shouldRetry({
    workflowCancelled: false,
    previousResult: "abandoned",
    started: "",
    classification: policy.STATES.ACQUISITION_ABANDONED,
    preflightResult: "success",
    attempt: 2,
    previousJob: "macos-arm64-retry-1",
  }), true);
  assert.equal(policy.shouldRetry({
    workflowCancelled: false,
    previousResult: "abandoned",
    started: "",
    classification: policy.STATES.ACQUISITION_ABANDONED,
    preflightResult: "success",
    attempt: 3,
    previousJob: "macos-arm64-retry-1",
  }), false, "CI-M06");
});

test("CI-M07 a retry may follow only the matching previous macOS job", () => {
  assert.equal(policy.shouldRetry({
    workflowCancelled: false,
    previousResult: "abandoned",
    started: "",
    classification: policy.STATES.ACQUISITION_ABANDONED,
    preflightResult: "success",
    attempt: 1,
    previousJob: "linux-x86_64",
  }), false, "CI-M07");
  assert.equal(policy.shouldRetry({
    workflowCancelled: false,
    previousResult: "abandoned",
    started: "",
    classification: policy.STATES.ACQUISITION_ABANDONED,
    preflightResult: "success",
    attempt: 1,
    previousJob: "macos-arm64",
  }), true);
});

test("CI-M08 a second retry claim for the same run and attempt is rejected", () => {
  const claims = new Set();
  assert.equal(policy.claimRetry(claims, { runId: 11, jobName: "macos-arm64-retry-1", attempt: 1 }).ok, true);
  assert.equal(policy.claimRetry(claims, { runId: 11, jobName: "macos-arm64-retry-1", attempt: 1 }).ok, false, "CI-M08");
});

test("CI-M09 evidence from an unexpected workflow identity is rejected", () => {
  assert.equal(policy.acceptEvidence({
    workflowName: "CI",
    headSha: SHA,
    candidateSha: SHA,
    runId: 9,
    jobId: 8,
  }), true);
  assert.equal(policy.acceptEvidence({
    workflowName: "Release",
    headSha: SHA,
    candidateSha: SHA,
    runId: 9,
    jobId: 8,
  }), false, "CI-M09");
});

test("CI-M10 skipped macOS qualification is not success", () => {
  const skipped = policy.aggregateQualification({
    preflight: "success",
    gates: "success",
    shards: "success",
    coverage: "success",
    mutation: "success",
    first: "skipped",
    retry1: "skipped",
    retry2: "skipped",
  });
  assert.equal(skipped.ok, false, "CI-M10");
});

test("CI-M11 exhausted acquisition attempts are not success", () => {
  const exhausted = policy.aggregateQualification({
    preflight: "success",
    gates: "success",
    shards: "success",
    coverage: "success",
    mutation: "success",
    first: "abandoned",
    retry1: "abandoned",
    retry2: "abandoned",
  });
  assert.equal(exhausted.ok, false, "CI-M11");
  assert.equal(exhausted.state, policy.STATES.BLOCKED_UPSTREAM_CAPACITY);
  assert.equal(policy.classifyAttempts([
    abandonedEvidence(),
    abandonedEvidence(),
    abandonedEvidence(),
  ]), policy.STATES.BLOCKED_UPSTREAM_CAPACITY);
});

test("CI-M12 evidence from an obsolete merge candidate is rejected", () => {
  assert.equal(policy.acceptEvidence({
    workflowName: "CI",
    headSha: OTHER,
    candidateSha: SHA,
    runId: 9,
    jobId: 8,
  }), false, "CI-M12");
});

test("CI-M13 qualification requires Darwin arm64 on the macos-15 label", () => {
  assert.equal(policy.assertPlatform({ os: "Darwin", arch: "arm64", label: "macos-15" }), true);
  assert.equal(policy.assertPlatform({ os: "Darwin", arch: "x86_64", label: "macos-15" }), false, "CI-M13");
  assert.equal(policy.assertPlatform({ os: "Linux", arch: "arm64", label: "macos-15" }), false, "CI-M13");
  assert.equal(policy.assertPlatform({ os: "Darwin", arch: "arm64", label: "macos-latest" }), false, "CI-M13");
});

test("zero steps alone are not classified as acquisition abandonment", () => {
  assert.equal(policy.classifyJob({
    labels: ["macos-15"],
    conclusion: "cancelled",
    actionsResult: "cancelled",
    runnerId: 0,
    runnerName: "",
    stepCount: 0,
    started: "",
    annotations: [],
    runConclusion: "cancelled",
  }), policy.STATES.SUPERSEDED);
  assert.equal(policy.classifyJob(abandonedEvidence()), policy.STATES.ACQUISITION_ABANDONED);
});

test("an executed failure stays behavioral even when the REST conclusion is cancelled", () => {
  assert.equal(policy.classifyJob({
    labels: ["macos-15"],
    conclusion: "cancelled",
    actionsResult: "failure",
    started: "true",
    stepCount: 17,
    runnerId: 7,
    runnerName: "GitHub Actions 7",
  }), policy.STATES.BEHAVIORAL_FAILURE);
});

test("the aggregate accepts only a successful deciding macOS attempt after preflight", () => {
  const base = {
    preflight: "success",
    gates: "success",
    shards: "success",
    coverage: "success",
    mutation: "success",
  };
  assert.equal(policy.aggregateQualification({ ...base, first: "success", retry1: "skipped", retry2: "skipped" }).ok, true);
  assert.equal(policy.aggregateQualification({ ...base, first: "abandoned", retry1: "success", retry2: "skipped" }).ok, true);
  assert.equal(policy.aggregateQualification({ ...base, first: "abandoned", retry1: "abandoned", retry2: "success" }).ok, true);
  assert.equal(policy.aggregateQualification({ ...base, preflight: "failure", first: "success", retry1: "skipped", retry2: "skipped" }).ok, false);
});

test("the CI workflow requests a Mac only after linux-preflight and keeps macos-15", () => {
  const ci = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /\n  linux-preflight:\n/);
  assert.match(ci, /\n  macos-arm64:\n    needs: \[linux-preflight\]\n    runs-on: macos-15\n/);
  assert.match(ci, /needs: \[linux-preflight, macos-arm64\]/);
  assert.match(ci, /needs: \[linux-preflight, macos-arm64-retry-1\]/);
  assert.match(ci, /node scripts\/ci\/macos_policy\.mjs enforce-aggregate/);
  assert.match(ci, /node scripts\/ci\/macos_policy\.mjs assert-platform/);
  assert.doesNotMatch(ci, /runs-on: macos-latest/);
  assert.doesNotMatch(ci, /paths-ignore:/);
  assert.doesNotMatch(ci, /workflow_run:/);
  const preflight = ci.slice(ci.indexOf("\n  linux-preflight:"), ci.indexOf("\n  test-gates:"));
  assert.match(preflight, /runs-on: ubuntu-22\.04/);
  assert.doesNotMatch(preflight, /macos-/);
});

test("REST cancelled zero-step jobs are acquisition failures only with the hosted annotation", () => {
  const unacquired = {
    id: 162000000001,
    run_id: 35000000001,
    name: "macos-arm64",
    conclusion: "cancelled",
    runner_id: 0,
    runner_name: null,
    labels: ["macos-15"],
    started_at: "2026-12-15T20:29:59Z",
    completed_at: "2026-12-15T20:46:11Z",
    steps: [],
  };
  const abandoned = policy.evidenceFromRestJob(unacquired, {
    actionsResult: "abandoned",
    annotations: [policy.ACQUISITION_ANNOTATION],
  });
  assert.equal(policy.classifyJob(abandoned), policy.STATES.ACQUISITION_ABANDONED);
  const cancelledOnly = policy.evidenceFromRestJob(unacquired, {
    actionsResult: "cancelled",
    runConclusion: "cancelled",
    annotations: [],
  });
  assert.equal(policy.classifyJob(cancelledOnly), policy.STATES.SUPERSEDED);
  const executed = policy.evidenceFromRestJob({
    ...unacquired,
    conclusion: "failure",
    runner_id: 42,
    runner_name: "GitHub Actions 42",
    steps: [{ name: "Record that a runner took this job", conclusion: "success" }],
  }, { started: "true", actionsResult: "failure" });
  assert.equal(policy.classifyJob(executed), policy.STATES.BEHAVIORAL_FAILURE);
});

test("paginated job listings keep every page and ignore a malformed page", () => {
  const jobs = policy.paginateJobs([
    { jobs: [{ id: 1, name: "macos-arm64" }] },
    { total_count: 2 },
    { jobs: [{ id: 2, name: "macos-arm64-retry-1" }] },
  ]);
  assert.deepEqual(jobs.map((job) => job.id), [1, 2]);
  assert.deepEqual(policy.paginateJobs(null), []);
});

test("enforce-aggregate fails closed when preflight or macOS qualification is missing", () => {
  const script = path.join(here, "macos_policy.mjs");
  const env = {
    PATH: process.env.PATH,
    PREFLIGHT_RESULT: "success",
    GATES_RESULT: "success",
    SHARDS_RESULT: "success",
    COVERAGE_RESULT: "success",
    MUTATION_RESULT: "success",
    MACOS_RESULT: "success",
    MACOS_RETRY_1_RESULT: "skipped",
    MACOS_RETRY_2_RESULT: "skipped",
  };
  assert.equal(spawnSync(process.execPath, [script, "enforce-aggregate"], { env }).status, 0);
  assert.notEqual(spawnSync(process.execPath, [script, "enforce-aggregate"], { env: { ...env, PREFLIGHT_RESULT: "failure" } }).status, 0);
  assert.notEqual(spawnSync(process.execPath, [script, "enforce-aggregate"], { env: { ...env, MACOS_RESULT: "skipped" } }).status, 0);
});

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
// Every mutation leg must execute in a read-only, network-isolated snapshot.
if (process.env.NEXUS_MACOS_POLICY) {
  const sentinel = process.env.CI_ISOLATION_SENTINEL;
  assert.ok(sentinel, "missing host sentinel");
  assert.throws(() => fs.readFileSync(sentinel), { code: "ENOENT" });
  assert.throws(() => fs.writeFileSync(path.join(here, "write-probe"), "probe", { flag: "wx" }), { code: "EROFS" });
  assert.throws(() => fs.accessSync(here, fs.constants.W_OK), { code: "EROFS" });
  assert.deepEqual(fs.readFileSync("/proc/net/dev", "utf8").trim().split("\n").slice(2)
    .map(line => line.split(":")[0].trim()), ["lo"]);
}
const policy = await import(policyUrl);

const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function abandonedEvidence(overrides = {}) {
  return {
    labels: ["macos-latest"],
    expectedLabels: ["macos-latest"],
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

test("model: linux preflight must succeed before a Mac is admitted", () => {
  assert.equal(policy.admitMacos("success"), true);
  assert.equal(policy.admitMacos("failure"), false, "CI-M01");
  assert.equal(policy.admitMacos("skipped"), false, "CI-M01");
  assert.equal(policy.admitMacos(""), false, "CI-M01");
});

test("model: a failed preflight cannot request a Mac runner", () => {
  assert.equal(policy.requestMacos({ preflightResult: "success", workflowCancelled: false }), true);
  assert.equal(policy.requestMacos({ preflightResult: "failure", workflowCancelled: false }), false, "CI-M02");
  assert.equal(policy.requestMacos({ preflightResult: "success", workflowCancelled: true }), false, "CI-M02");
});

test("CI-M03 an executed behavioral failure is never retried", () => {
  const evidence = {
    labels: ["macos-latest"],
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
    classification: policy.STATES.ACQUISITION_ABANDONED,
    started: "",
    preflightResult: "success",
    attempt: 1,
    previousJob: "macos-arm64",
  }), false, "CI-M03");
});

test("CI-M04 a cancelled or superseded run is never retried", () => {
  assert.equal(policy.classifyJob({
    labels: ["macos-latest"],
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

test("model: a second retry claim for the same run and attempt is rejected", () => {
  const claims = new Set();
  assert.equal(policy.claimRetry(claims, { runId: 11, jobName: "macos-arm64-retry-1", attempt: 1 }).ok, true);
  assert.equal(policy.claimRetry(claims, { runId: 11, jobName: "macos-arm64-retry-1", attempt: 1 }).ok, false, "CI-M08");
});

test("model: evidence from an unexpected workflow identity is rejected", () => {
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
  assert.equal(exhausted.state, policy.STATES.INFRASTRUCTURE_FAILURE, "abandonment alone is not proof of capacity");
  assert.equal(policy.classifyAttempts([
    abandonedEvidence(),
    abandonedEvidence(),
    abandonedEvidence(),
  ]), policy.STATES.BLOCKED_UPSTREAM_CAPACITY);
});

test("model: evidence from an obsolete merge candidate is rejected", () => {
  assert.equal(policy.acceptEvidence({
    workflowName: "CI",
    headSha: OTHER,
    candidateSha: SHA,
    runId: 9,
    jobId: 8,
  }), false, "CI-M12");
});

test("CI-M13 qualification requires Darwin arm64 on the macos-latest label", () => {
  assert.equal(policy.assertPlatform({ os: "Darwin", arch: "arm64", label: "macos-latest" }), true);
  assert.equal(policy.assertPlatform({ os: "Darwin", arch: "x86_64", label: "macos-latest" }), false, "CI-M13");
  assert.equal(policy.assertPlatform({ os: "Linux", arch: "arm64", label: "macos-latest" }), false, "CI-M13");
  assert.equal(policy.assertPlatform({ os: "Darwin", arch: "arm64", label: "macos-15" }), false, "CI-M13");
});

test("zero steps alone are not classified as acquisition abandonment", () => {
  assert.equal(policy.classifyJob({
    labels: ["macos-latest"],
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
    labels: ["macos-latest"],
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

test("the CI workflow requests a Mac only after linux-preflight and keeps macos-latest", () => {
  const ci = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /\n  linux-preflight:\n/);
  assert.match(ci, /\n  macos-arm64:\n    needs: \[linux-preflight\]\n    runs-on: macos-latest\n/);
  assert.match(ci, /needs: \[linux-preflight, macos-arm64\]/);
  assert.match(ci, /needs: \[linux-preflight, macos-arm64-retry-1\]/);
  assert.match(ci, /node scripts\/ci\/macos_policy\.mjs enforce-aggregate/);
  assert.match(ci, /node scripts\/ci\/macos_policy\.mjs assert-platform/);
  assert.doesNotMatch(ci, /runs-on: macos-15/);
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
    labels: ["macos-latest"],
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

test("release and keychain jobs enforce native Apple Silicon before use", () => {
  for (const [file, label, operation] of [
    ["release", "runs-on: macos-latest", "bash scripts/package-macos.sh"],
    ["keychain-platform", "os: [ubuntu-24.04, macos-latest]", "Exercise the real macOS Keychain"],
  ]) {
    const workflow = fs.readFileSync(new URL("../../.github/workflows/" + file + ".yml", import.meta.url), "utf8");
    assert.ok(workflow.includes(label), file);
    const gate = workflow.indexOf("node scripts/ci/macos_policy.mjs assert-platform");
    assert.ok(gate > workflow.indexOf(label) && gate < workflow.indexOf(operation), file);
  }
});

test("CI-M14 missing acquisition classification cannot authorize retry", () => {
  assert.equal(policy.shouldRetry({ previousJob: "macos-arm64", attempt: 1,
    previousResult: "abandoned", preflightResult: "success" }), false, "CI-M14");
});

test("CI-M15 only the exact unassigned attempt with a hosted annotation may retry", () => {
  const { job, input, annotations } = retryFixture();
  const decide = (jobs, messages = annotations) => policy.retryFromJobs(input, jobs, id => {
    assert.equal(id, 12);
    return messages;
  });
  assert.equal(decide([job]), true);
  assert.equal(decide([job], []), false, "CI-M15");
  for (const change of [{ run_attempt: 2 }, { run_id: 101 }, { head_sha: OTHER }, { steps: [{}] },
    { steps: undefined }, { runner_id: 3 }, { conclusion: "failure" }, { labels: ["macos-15"] }]) {
    assert.equal(decide([{ ...job, ...change }]), false);
  }
  assert.equal(decide([job, job]), false);
  assert.equal(decide([]), false);
  assert.equal(decide([job], [{ ...annotations[0], message: "not " + policy.ACQUISITION_ANNOTATION }]), false);
});

test("CI verdict requires one named test and the exact assertion", async () => {
  const { classify } = await import("../mutation/ci_verdict.mjs");
  const name = "CI-M15 fixture", marker = "CI-M15";
  const record = (status, ...events) => ({ status, stdout: JSON.stringify({ events }), stderr: "" });
  const pass = { type: "pass", name, skip: false };
  const fail = { type: "fail", name, message: marker, code: "ERR_ASSERTION" };
  const baseline = record(0, pass);
  const verdict = mutant => classify(baseline, mutant, baseline, { name, marker });
  assert.equal(verdict(record(1, fail)), "KILLED");
  for (const mutant of [record(1, { ...fail, message: "other" }), record(1, { ...fail, code: "SyntaxError" }),
    record(1, fail, pass), record(1, { ...fail, name: "wrong" }), record(0), { status: null, stdout: "" }]) {
    assert.notEqual(verdict(mutant), "KILLED");
  }
  assert.equal(classify(record(0), record(1, fail), baseline, { name, marker }), "BLOCKED");
  assert.equal(classify(baseline, record(1, fail), record(0), { name, marker }), "ERROR");
});

test("CI-M01 failed preflight blocks aggregate qualification", () => {
  const passing = { preflight: "success", gates: "success", shards: "success", coverage: "success",
    mutation: "success", first: "success", retry1: "skipped", retry2: "skipped" };
  assert.equal(policy.aggregateQualification(passing).ok, true);
  for (const preflight of ["failure", "skipped", ""]) {
    assert.equal(policy.aggregateQualification({ ...passing, preflight }).ok, false, "CI-M01");
  }
});

function retryFixture() {
  const input = { runId: 102, runAttempt: 3, head: SHA, previousJob: "macos-arm64", attempt: 1,
    previousResult: "abandoned", preflightResult: "success", started: "" };
  const job = { id: 12, name: input.previousJob, run_id: 102, run_attempt: 3, head_sha: SHA,
    labels: ["macos-latest"], status: "completed", conclusion: "cancelled", runner_id: 0, runner_name: "", steps: [] };
  const annotations = [{ annotation_level: "failure", message: policy.ACQUISITION_ANNOTATION }];
  const decide = (jobs, overrides = {}) => policy.retryFromJobs({ ...input, ...overrides }, jobs, () => annotations);
  assert.equal(decide([job]), true);
  return { job, decide, input, annotations };
}

test("CI-M02 failed preflight blocks a retry", () => {
  const { job, decide } = retryFixture();
  assert.equal(decide([job], { preflightResult: "failure" }), false, "CI-M02");
});

test("CI-M08 duplicate matching jobs block retry", () => {
  const { job, decide } = retryFixture();
  assert.equal(decide([job, { ...job, id: 13 }]), false, "CI-M08");
});

test("CI-M09 a job from another workflow run cannot authorize retry", () => {
  const { job, decide } = retryFixture();
  assert.equal(decide([{ ...job, run_id: 101 }]), false, "CI-M09");
});

test("CI-M12 a job from another head cannot authorize retry", () => {
  const { job, decide } = retryFixture();
  assert.equal(decide([{ ...job, head_sha: OTHER }]), false, "CI-M12");
});

for (const [id, key] of [["CI-M16", "gates"], ["CI-M17", "shards"], ["CI-M18", "coverage"], ["CI-M19", "mutation"]]) {
  test(`${id} aggregate rejects missing or unsuccessful ${key}`, () => {
    const input = { preflight: "success", gates: "success", shards: "success", coverage: "success",
      mutation: "success", first: "success", retry1: "skipped", retry2: "skipped" };
    assert.equal(policy.aggregateQualification(input).ok, true);
    for (const value of ["failure", "skipped", "cancelled", "", undefined]) {
      assert.equal(policy.aggregateQualification({ ...input, [key]: value }).ok, false, id);
    }
  });
}

test("CI-M20 unassigned nullable runner fields still require acquisition proof", () => {
  const { job, input, annotations } = retryFixture();
  for (const runner_id of [0, null]) {
    for (const runner_name of ["", null]) {
      const jobs = [{ ...job, runner_id, runner_name }];
      assert.equal(policy.retryFromJobs(input, jobs, () => annotations), true, "CI-M20");
      assert.equal(policy.retryFromJobs(input, jobs, () => []), false);
    }
  }
  for (const change of [{ runner_id: undefined }, { runner_name: undefined }, { runner_name: "runner" }]) {
    assert.equal(policy.retryFromJobs(input, [{ ...job, ...change }], () => annotations), false);
  }
});

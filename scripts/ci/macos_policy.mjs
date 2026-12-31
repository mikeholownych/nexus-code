#!/usr/bin/env node
// Decision logic for hosted macOS qualification. The CI workflow calls this
// module; tests and mutation runs exercise the same functions.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const QUALIFICATION_LABEL = "macos-latest";
export const RETRY_BUDGET = 2;
export const EXPECTED_WORKFLOW = "CI";
export const ACQUISITION_ANNOTATION =
  "The job was not acquired by Runner of type hosted even after multiple attempts";

export const STATES = Object.freeze({
  ACQUISITION_ABANDONED: "ACQUISITION_ABANDONED",
  RUNNER_STARTED: "RUNNER_STARTED",
  BEHAVIORAL_FAILURE: "BEHAVIORAL_FAILURE",
  INFRASTRUCTURE_FAILURE: "INFRASTRUCTURE_FAILURE",
  SUPERSEDED: "SUPERSEDED",
  QUALIFICATION_PASSED: "QUALIFICATION_PASSED",
  BLOCKED_UPSTREAM_CAPACITY: "BLOCKED_UPSTREAM_CAPACITY",
});

const ACCEPTED_MACOS = new Set([
  "success/skipped/skipped",
  "abandoned/success/skipped",
  "abandoned/abandoned/success",
]);

function annotationsOf(evidence) {
  return Array.isArray(evidence?.annotations) ? evidence.annotations.map(String) : [];
}

export function hasAcquisitionAnnotation(evidence) {
  return annotationsOf(evidence).some((text) => text.includes(ACQUISITION_ANNOTATION));
}

function startedOf(evidence) {
  return evidence?.started === true || evidence?.started === "true";
}

function stepCountOf(evidence) {
  if (Number.isFinite(evidence?.stepCount)) return Number(evidence.stepCount);
  return Array.isArray(evidence?.steps) ? evidence.steps.length : 0;
}

function runnerUnassigned(evidence) {
  const runnerId = evidence?.runnerId;
  const runnerName = evidence?.runnerName;
  return (runnerId === 0 || runnerId === "0" || runnerId == null) && !runnerName;
}

function labelsMatch(evidence) {
  const expected = evidence?.expectedLabels ?? [QUALIFICATION_LABEL];
  const labels = Array.isArray(evidence?.labels) ? evidence.labels : [];
  return expected.every((label) => labels.includes(label));
}

export function admitMacos(preflightResult) {
  return preflightResult === "success";
}

export function requestMacos({ preflightResult, workflowCancelled } = {}) {
  if (workflowCancelled) return false;
  return admitMacos(preflightResult);
}

export function classifyJob(evidence = {}) {
  const started = startedOf(evidence);
  const steps = stepCountOf(evidence);
  const conclusion = evidence.conclusion ?? "";
  const actionsResult = evidence.actionsResult ?? conclusion;
  const runConclusion = evidence.runConclusion ?? "";

  if (evidence.superseded === true || evidence.obsoleteCandidate === true) {
    return STATES.SUPERSEDED;
  }
  if (!labelsMatch(evidence) && (evidence.labels || evidence.expectedLabels)) {
    return STATES.INFRASTRUCTURE_FAILURE;
  }
  if (started && (conclusion === "success" || actionsResult === "success")) {
    return STATES.QUALIFICATION_PASSED;
  }
  if (started && (conclusion === "failure" || actionsResult === "failure")) {
    return STATES.BEHAVIORAL_FAILURE;
  }
  if (started && (conclusion === "cancelled" || actionsResult === "cancelled")) {
    return runConclusion === "cancelled" ? STATES.SUPERSEDED : STATES.INFRASTRUCTURE_FAILURE;
  }
  if (started) return STATES.RUNNER_STARTED;

  const acquisitionShape =
    runnerUnassigned(evidence) &&
    steps === 0 &&
    (actionsResult === "abandoned" || conclusion === "abandoned" || conclusion === "cancelled");
  if (acquisitionShape && hasAcquisitionAnnotation(evidence)) {
    return STATES.ACQUISITION_ABANDONED;
  }
  if (!started && (conclusion === "cancelled" || runConclusion === "cancelled") && !hasAcquisitionAnnotation(evidence)) {
    return STATES.SUPERSEDED;
  }
  if (!started && actionsResult === "abandoned" && acquisitionShape) {
    return STATES.INFRASTRUCTURE_FAILURE;
  }
  return STATES.INFRASTRUCTURE_FAILURE;
}

export function classifyAttempts(attempts) {
  const states = attempts.map((attempt) => classifyJob(attempt));
  if (states.length > 0 && states.every((state) => state === STATES.ACQUISITION_ABANDONED)) {
    return STATES.BLOCKED_UPSTREAM_CAPACITY;
  }
  if (states.includes(STATES.QUALIFICATION_PASSED)) return STATES.QUALIFICATION_PASSED;
  if (states.includes(STATES.BEHAVIORAL_FAILURE)) return STATES.BEHAVIORAL_FAILURE;
  if (states.includes(STATES.SUPERSEDED)) return STATES.SUPERSEDED;
  return states.at(-1) ?? STATES.INFRASTRUCTURE_FAILURE;
}

export function shouldRetry(input = {}) {
  if (input.workflowCancelled) return false;
  if (input.started === true || input.started === "true") return false;
  if (input.previousResult !== "abandoned") return false;
  if (input.classification !== STATES.ACQUISITION_ABANDONED) return false;
  if (input.preflightResult !== "success") return false;
  const attempt = Number(input.attempt ?? 0);
  if (!(attempt >= 1 && attempt <= RETRY_BUDGET)) return false;
  const expectedPrevious = attempt === 1 ? "macos-arm64" : "macos-arm64-retry-1";
  if (input.previousJob !== expectedPrevious) return false;
  return true;
}

export function aggregateQualification({ preflight, gates, shards, coverage, mutation, first, retry1, retry2 } = {}) {
  if (preflight !== "success") {
    return { ok: false, state: STATES.INFRASTRUCTURE_FAILURE, reason: "linux preflight did not succeed" };
  }
  if (gates !== "success" || shards !== "success" || coverage !== "success" || mutation !== "success") {
    return { ok: false, state: STATES.BEHAVIORAL_FAILURE, reason: "a required Linux gate did not succeed" };
  }
  const key = `${first}/${retry1}/${retry2}`;
  if (ACCEPTED_MACOS.has(key)) return { ok: true, state: STATES.QUALIFICATION_PASSED };
  if (first === "abandoned" && retry1 === "abandoned" && retry2 === "abandoned") {
    return { ok: false, state: STATES.INFRASTRUCTURE_FAILURE, reason: "every macOS attempt was abandoned" };
  }
  if ([first, retry1, retry2].every((value) => value === "skipped" || value === "" || value == null)) {
    return { ok: false, state: STATES.INFRASTRUCTURE_FAILURE, reason: "macOS qualification was skipped" };
  }
  if (first === "failure" || retry1 === "failure" || retry2 === "failure") {
    return { ok: false, state: STATES.BEHAVIORAL_FAILURE, reason: "macOS qualification failed after a runner started" };
  }
  return { ok: false, state: STATES.INFRASTRUCTURE_FAILURE, reason: "macOS did not pass" };
}

export function assertPlatform({ os, arch, label } = {}) {
  return os === "Darwin" && arch === "arm64" && label === QUALIFICATION_LABEL;
}

export function acceptEvidence({ workflowName, headSha, candidateSha, runId, jobId } = {}) {
  if (workflowName !== EXPECTED_WORKFLOW) return false;
  if (typeof headSha !== "string" || typeof candidateSha !== "string") return false;
  if (!/^[0-9a-f]{40}$/.test(headSha) || headSha !== candidateSha) return false;
  if (!Number.isInteger(runId) || runId <= 0) return false;
  if (jobId !== undefined && (!Number.isInteger(jobId) || jobId <= 0)) return false;
  return true;
}

// GitHub REST job payloads report an unacquired hosted job as conclusion
// "cancelled" with runner_id 0 and an empty steps array. Actions exposes the
// same attempt as result "abandoned". started_at is not a runner-start signal:
// unacquired jobs can copy created_at into started_at.
export function evidenceFromRestJob(job, extras = {}) {
  if (!job || typeof job !== "object") return {};
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const startedOutput = extras.started;
  const started = startedOutput === true || startedOutput === "true" || steps.length > 0;
  return {
    jobId: job.id,
    runId: job.run_id,
    name: job.name,
    labels: Array.isArray(job.labels) ? job.labels : [],
    expectedLabels: extras.expectedLabels ?? [QUALIFICATION_LABEL],
    conclusion: job.conclusion ?? "",
    actionsResult: extras.actionsResult ?? job.conclusion ?? "",
    runnerId: job.runner_id ?? 0,
    runnerName: job.runner_name ?? "",
    steps,
    stepCount: steps.length,
    started: started ? "true" : "",
    annotations: Array.isArray(extras.annotations) ? extras.annotations : [],
    runConclusion: extras.runConclusion ?? "",
    superseded: extras.superseded === true,
    obsoleteCandidate: extras.obsoleteCandidate === true,
  };
}

export function paginateJobs(pages) {
  if (!Array.isArray(pages)) return [];
  const jobs = [];
  for (const page of pages) {
    if (!page || !Array.isArray(page.jobs)) continue;
    for (const job of page.jobs) jobs.push(job);
  }
  return jobs;
}

export function claimRetry(claims, { runId, jobName, attempt } = {}) {
  if (!(claims instanceof Set)) throw new Error("retry claims must be a Set");
  if (!Number.isInteger(runId) || runId <= 0) return { ok: false, reason: "invalid run id" };
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > RETRY_BUDGET) {
    return { ok: false, reason: "retry budget exceeded" };
  }
  const key = `${runId}:${jobName}:${attempt}`;
  if (claims.has(key)) return { ok: false, reason: "duplicate retry" };
  claims.add(key);
  return { ok: true, key };
}

// Only the named job in this exact workflow attempt can authorize a new Mac.
// A zero-step cancellation alone is ambiguous. Missing REST data fails closed.
export function retryFromJobs(input, jobs, annotationsFor) {
  const matching = jobs.filter(job => job.name === input.previousJob);
  if (matching.length !== 1) return false;
  const job = matching[0];
  if (!Number.isSafeInteger(job.id) || job.id <= 0 || job.run_id !== input.runId ||
      job.run_attempt !== input.runAttempt || job.head_sha !== input.head ||
      job.status !== "completed" || job.conclusion !== "cancelled" ||
      ![0, null].includes(job.runner_id) || !["", null].includes(job.runner_name) ||
      !Array.isArray(job.steps) || job.steps.length !== 0) return false;
  const messages = annotationsFor(job.id)
    .filter(row => row.annotation_level === "failure" && row.message === ACQUISITION_ANNOTATION)
    .map(row => row.message);
  const evidence = evidenceFromRestJob(job, { annotations: messages, started: input.started,
    actionsResult: input.previousResult });
  return shouldRetry({ ...input, classification: classifyJob(evidence) });
}

function checkAcquisition(env) {
  const runId = Number(env.GITHUB_RUN_ID);
  const runAttempt = Number(env.GITHUB_RUN_ATTEMPT);
  if (!Number.isSafeInteger(runId) || runId <= 0 || !Number.isSafeInteger(runAttempt) || runAttempt <= 0 ||
      !/^[a-f0-9]{40}$/.test(env.HEAD_SHA)) throw new Error("Invalid run identity");
  const pages = endpoint => {
    const result = spawnSync("gh", ["api", "--paginate", "--slurp",
      "repos/" + env.GITHUB_REPOSITORY + "/" + endpoint], { encoding: "utf8", timeout: 30000 });
    if (result.status !== 0) throw new Error("Could not retrieve hosted attempt evidence");
    return JSON.parse(result.stdout);
  };
  const jobs = paginateJobs(pages("actions/runs/" + runId + "/attempts/" + runAttempt + "/jobs?per_page=100"));
  const retry = retryFromJobs({ runId, runAttempt, head: env.HEAD_SHA, previousJob: env.PREVIOUS_JOB,
    attempt: Number(env.RETRY_NUMBER), previousResult: env.PREVIOUS_RESULT, started: env.STARTED,
    preflightResult: env.PREFLIGHT_RESULT }, jobs, id => pages("check-runs/" + id + "/annotations").flat());
  console.log("retry=" + retry);
}

function uname(flag) {
  const result = spawnSync("uname", [flag], { encoding: "utf8" });
  if (result.status !== 0) return "";
  return result.stdout.trim();
}

function enforceAggregateFromEnv(env = process.env) {
  const decision = aggregateQualification({
    preflight: env.PREFLIGHT_RESULT,
    gates: env.GATES_RESULT,
    shards: env.SHARDS_RESULT,
    coverage: env.COVERAGE_RESULT,
    mutation: env.MUTATION_RESULT,
    first: env.MACOS_RESULT,
    retry1: env.MACOS_RETRY_1_RESULT,
    retry2: env.MACOS_RETRY_2_RESULT,
  });
  console.log(`linux-preflight: ${env.PREFLIGHT_RESULT}`);
  console.log(`test-gates: ${env.GATES_RESULT}`);
  console.log(`test-shard: ${env.SHARDS_RESULT}`);
  console.log(`diff-coverage: ${env.COVERAGE_RESULT}`);
  console.log(`critical-mutation: ${env.MUTATION_RESULT}`);
  console.log(`macos-arm64: ${env.MACOS_RESULT}, retry 1: ${env.MACOS_RETRY_1_RESULT}, retry 2: ${env.MACOS_RETRY_2_RESULT}`);
  console.log(`macos-state: ${decision.state}`);
  if (!decision.ok) {
    console.error(`::error::${decision.reason}. Inspect runner annotations before retrying.`);
    process.exit(1);
  }
}

function assertPlatformFromHost(env = process.env) {
  const observed = {
    os: uname("-s"),
    arch: uname("-m"),
    label: env.RUNNER_LABEL || env.NEXUS_MACOS_LABEL || "",
  };
  console.log(`platform: ${observed.os}/${observed.arch} label=${observed.label}`);
  if (!assertPlatform(observed)) {
    console.error("::error::macOS qualification requires Darwin arm64 on the macos-latest label");
    process.exit(1);
  }
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  const command = process.argv[2];
  if (command === "enforce-aggregate") enforceAggregateFromEnv();
  else if (command === "check-acquisition") checkAcquisition(process.env);
  else if (command === "assert-platform") assertPlatformFromHost();
  else {
    console.error("usage: macos_policy.mjs enforce-aggregate|assert-platform|check-acquisition");
    process.exit(2);
  }
}

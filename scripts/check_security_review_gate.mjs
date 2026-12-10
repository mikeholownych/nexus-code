import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const CODERABBIT_APP_ID = 347564;

const skippedReview = /review\s+(?:skipped|paused|rate[- ]limited|not run|not started)|automatic reviews are disabled|reviews are disabled/i;
const completedReview = /^review\s+(?:complete|completed|finished)\b/i;

export function isSecuritySensitivePath(path) {
  const normalized = String(path).replaceAll("\\", "/").replace(/^\.\//, "");
  const segments = normalized.split("/");
  const filename = segments.at(-1) ?? "";

  if (segments.some((segment) => segment.toLowerCase().startsWith("sandbox"))) return true;
  if (segments.some((segment) => segment.toLowerCase() === "worktrunk")) return true;
  if (filename === "file_ops.rs") return true;
  if (normalized === ".github/CODEOWNERS") return true;
  if (normalized.startsWith("scripts/check_security_review_gate.")) return true;

  return segments.length === 3
    && segments[0] === ".github"
    && segments[1] === "workflows"
    && /(?:^|[-_])(?:release|publish|security-review)(?:[-_.]|$)/i.test(filename);
}

function currentHeadReview(checkRuns, headSha) {
  return checkRuns.some((check) => {
    if (check.name !== "CodeRabbit" || check.head_sha !== headSha) return false;
    if (check.app?.id !== CODERABBIT_APP_ID || check.app?.slug !== "coderabbitai") return false;
    if (check.status !== "completed" || check.conclusion !== "success") return false;
    const output = `${check.output?.title ?? ""}\n${check.output?.summary ?? ""}`;
    return !skippedReview.test(output);
  });
}

function latest(items) {
  return [...items].sort((left, right) => Date.parse(right.updated_at ?? right.created_at ?? "") - Date.parse(left.updated_at ?? left.created_at ?? ""))[0];
}

function currentHeadCommitStatus(statuses) {
  // GitHub omits the SHA from each status object; runSecurityReviewGate fetched this list by the head SHA.
  const status = latest(statuses.filter((candidate) =>
    candidate.context === "CodeRabbit"
      && candidate.state === "success"
      && String(candidate.avatar_url ?? "").includes(`/in/${CODERABBIT_APP_ID}`)
      && completedReview.test(candidate.description ?? "")
      && !skippedReview.test(candidate.description ?? ""),
  ));
  return status !== undefined;
}

function currentHeadReviewObject(reviews, headSha) {
  return reviews.some((review) =>
    review.commit_id === headSha
      && review.user?.login === "coderabbitai[bot]"
      && ["APPROVED", "COMMENTED"].includes(review.state)
      && Boolean(review.body?.trim())
      && !skippedReview.test(review.body),
  );
}

export function evaluateSecurityReviewGate({ changedFiles, headSha, checkRuns = [], statuses = [], reviews = [] }) {
  const sensitiveFiles = changedFiles.filter(isSecuritySensitivePath);
  if (sensitiveFiles.length === 0) {
    return { passed: true, reason: "no security-sensitive paths changed" };
  }

  if (!headSha) return { passed: false, reason: "pull request head SHA is unavailable" };
  if (currentHeadReview(checkRuns, headSha)
    || currentHeadCommitStatus(statuses)
    || currentHeadReviewObject(reviews, headSha)) {
    return { passed: true, reason: "CodeRabbit completed a review of the current head" };
  }

  return {
    passed: false,
    reason: `an actual CodeRabbit review of ${headSha} is required for: ${sensitiveFiles.join(", ")}`,
  };
}

async function apiGet(url, token) {
  const response = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!response.ok) throw new Error(`GitHub API ${response.status} for ${url}`);
  return response.json();
}

async function apiGetAll(url, token) {
  const values = [];
  for (let page = 1; ; page += 1) {
    const separator = url.includes("?") ? "&" : "?";
    const value = await apiGet(`${url}${separator}per_page=100&page=${page}`, token);
    values.push(...value);
    if (value.length < 100) return values;
  }
}

export async function runSecurityReviewGate({ event, apiUrl, repository, token }) {
  const pullNumber = event.pull_request?.number;
  if (!Number.isInteger(pullNumber)) throw new Error("GitHub event does not identify a pull request");
  const root = `${apiUrl}/repos/${repository}`;
  const pull = await apiGet(`${root}/pulls/${pullNumber}`, token);
  const headSha = pull.head?.sha;
  if (!headSha) throw new Error("GitHub API did not return the pull request head SHA");

  const [files, statuses, checksResponse, reviews] = await Promise.all([
    apiGetAll(`${root}/pulls/${pullNumber}/files`, token),
    apiGetAll(`${root}/commits/${headSha}/statuses`, token),
    apiGet(`${root}/commits/${headSha}/check-runs?filter=latest&per_page=100`, token),
    apiGetAll(`${root}/pulls/${pullNumber}/reviews`, token),
  ]);

  const result = evaluateSecurityReviewGate({
    changedFiles: files.map((file) => file.filename),
    headSha,
    checkRuns: checksResponse.check_runs ?? [],
    statuses,
    reviews,
  });
  return { ...result, headSha, sensitiveFiles: files.map((file) => file.filename).filter(isSecuritySensitivePath) };
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  const apiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!token || !repository || !eventPath) throw new Error("GITHUB_TOKEN, GITHUB_REPOSITORY, and GITHUB_EVENT_PATH are required");

  const event = JSON.parse(await readFile(eventPath, "utf8"));
  const result = await runSecurityReviewGate({ event, apiUrl, repository, token });
  console.log(result.reason);
  if (!result.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

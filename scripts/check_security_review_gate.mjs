import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const CODERABBIT_APP_ID = 347564;
export const MAX_COMPARE_FILES = 300;

const skippedReview = /review\s+(?:skipped|paused|rate[- ]limited|not run|not started)|no files (?:are )?(?:available )?to review|no files (?:were )?reviewed|no files selected for review|automatic reviews are disabled|reviews are disabled/i;
const unavailableReview = /\breview\s+rate[- ]limited\b|\breviews?\s+(?:are|is)\s+disabled\b/i;
const completedReview = /^review\s+(?:complete|completed|finished)\b/i;

export function isSecuritySensitivePath(path) {
  const normalized = String(path).replaceAll("\\", "/").replace(/^\.\//, "");
  const segments = normalized.split("/");
  const filename = segments.at(-1) ?? "";

  if (segments.some((segment) => segment.toLowerCase().startsWith("sandbox"))) return true;
  if (segments.some((segment) => segment.toLowerCase() === "worktrunk")) return true;
  if (filename === "file_ops.rs") return true;
  if (normalized === ".github/CODEOWNERS") return true;
  if (normalized === ".github/workflows/ci.yml" || normalized === "cli/package.json") return true;
  if (normalized === "scripts/check_npm_publish_guard.mjs"
    || normalized === "cli/scripts/check-publish-guard.mjs"
    || normalized === "cli/test/lib_entry.test.ts") return true;
  if (normalized.startsWith("scripts/check_security_review_gate.") || normalized === "cli/test/security_review_gate.test.mjs") return true;

  return segments.length === 3
    && segments[0] === ".github"
    && segments[1] === "workflows"
    && /\.ya?ml$/i.test(filename);
}

function currentHeadReview(checkRuns, headSha) {
  const check = latest(checkRuns.filter((candidate) => candidate.name === "CodeRabbit"));
  if (!check || check.head_sha !== headSha) return false;
  if (check.app?.id !== CODERABBIT_APP_ID || check.app?.slug !== "coderabbitai") return false;
  if (check.status !== "completed" || check.conclusion !== "success") return false;
  const output = [check.output?.title, check.output?.summary, check.output?.text]
    .filter((value) => typeof value === "string")
    .join("\n");
  return output.trim().length > 0 && !skippedReview.test(output);
}

function latest(items) {
  return [...items].sort((left, right) => {
    const timestamp = (item) => {
      const parsed = Date.parse(item.started_at ?? item.updated_at ?? item.submitted_at ?? item.completed_at ?? item.created_at ?? "");
      return Number.isFinite(parsed) ? parsed : 0;
    };
    return timestamp(right) - timestamp(left);
  })[0];
}

function isCodeRabbitAvatarUrl(value) {
  try {
    const avatar = new URL(value);
    return avatar.protocol === "https:"
      && avatar.hostname === "avatars.githubusercontent.com"
      && avatar.pathname === `/in/${CODERABBIT_APP_ID}`;
  } catch {
    return false;
  }
}

function currentHeadCommitStatus(statuses) {
  // GitHub omits the SHA from each status object; runSecurityReviewGate fetched this list by the head SHA.
  const status = latest(statuses.filter((candidate) => candidate.context === "CodeRabbit"));
  return status?.state === "success"
    && isCodeRabbitAvatarUrl(status.avatar_url)
    && completedReview.test(status.description ?? "")
    && !skippedReview.test(status.description ?? "");
}

function currentHeadReviewObject(reviews, headSha) {
  const review = latest(reviews.filter((candidate) =>
    candidate.commit_id === headSha && candidate.user?.login === "coderabbitai[bot]",
  ));
  return ["APPROVED", "COMMENTED"].includes(review?.state)
    && Boolean(review.body?.trim())
    && !skippedReview.test(review.body);
}

function currentHeadCodeRabbitUnavailable(checkRuns, statuses, headSha) {
  const check = latest(checkRuns.filter((candidate) => candidate.name === "CodeRabbit"));
  const checkOutput = [check?.output?.title, check?.output?.summary, check?.output?.text]
    .filter((value) => typeof value === "string")
    .join("\n");
  if (check?.head_sha === headSha
    && check.app?.id === CODERABBIT_APP_ID
    && check.app?.slug === "coderabbitai"
    && check.status === "completed"
    && unavailableReview.test(checkOutput)) return true;

  const status = latest(statuses.filter((candidate) => candidate.context === "CodeRabbit"));
  return ["success", "failure", "error"].includes(status?.state)
    && isCodeRabbitAvatarUrl(status?.avatar_url)
    && unavailableReview.test(status?.description ?? "");
}

function currentHeadOwnerApproval(reviews, headSha, repositoryOwner) {
  if (typeof repositoryOwner !== "string" || !repositoryOwner.trim()) return false;
  const owner = repositoryOwner.toLowerCase();
  const review = latest(reviews.filter((candidate) =>
    candidate.commit_id === headSha && candidate.user?.login?.toLowerCase() === owner,
  ));
  return review?.state === "APPROVED";
}

function isReleaseBranch(ref) {
  return typeof ref === "string" && /^release\/v\d+\.\d+\.\d+$/.test(ref);
}

export function evaluateSecurityReviewGate({ changedFiles, headSha, baseRefName, checkRuns = [], statuses = [], reviews = [], repositoryOwner }) {
  const filePaths = changedFiles.map((file) => typeof file === "string"
    ? [file]
    : [file.filename, file.previous_filename].filter((value) => typeof value === "string"));
  const sensitiveFiles = [...new Set(filePaths
    .filter((paths) => paths.some(isSecuritySensitivePath))
    .flat())];
  if (sensitiveFiles.length === 0) {
    return { passed: true, reason: "no security-sensitive paths changed", sensitiveFiles };
  }

  if (!headSha) return { passed: false, reason: "pull request head SHA is unavailable" };
  if (currentHeadReview(checkRuns, headSha)
    || currentHeadCommitStatus(statuses)
    || currentHeadReviewObject(reviews, headSha)) {
    return { passed: true, reason: "CodeRabbit completed a review of the current head", sensitiveFiles };
  }

  if (isReleaseBranch(baseRefName)
    && currentHeadCodeRabbitUnavailable(checkRuns, statuses, headSha)
    && currentHeadOwnerApproval(reviews, headSha, repositoryOwner)) {
    return {
      passed: true,
      reason: "repository owner approved the current head while CodeRabbit is unavailable",
      sensitiveFiles,
    };
  }

  return {
    passed: false,
    reason: `an actual CodeRabbit review of ${headSha} is required for: ${sensitiveFiles.join(", ")}`,
    sensitiveFiles,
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

async function apiGetCheckRuns(url, token) {
  const checkRuns = [];
  for (let page = 1; ; page += 1) {
    const separator = url.includes("?") ? "&" : "?";
    const response = await apiGet(`${url}${separator}per_page=100&page=${page}`, token);
    const currentPage = response.check_runs ?? [];
    checkRuns.push(...currentPage);
    if (currentPage.length < 100) return checkRuns;
  }
}

export async function runSecurityReviewGate({ event, apiUrl, repository, token, expectedHeadSha, pollAttempts = 0, pollIntervalMs = 15_000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const pullNumber = event.pull_request?.number;
  if (!Number.isInteger(pullNumber)) throw new Error("GitHub event does not identify a pull request");
  const root = `${apiUrl}/repos/${repository}`;
  const eventHeadSha = event.pull_request.head?.sha;
  if (!eventHeadSha) throw new Error("GitHub event does not include the pull request head SHA");
  if (expectedHeadSha !== undefined && expectedHeadSha !== eventHeadSha) {
    throw new Error(`workflow head mismatch: expected ${expectedHeadSha}, event ${eventHeadSha}`);
  }
  for (let attempt = 0; ; attempt += 1) {
    const pull = await apiGet(`${root}/pulls/${pullNumber}`, token);
    const headSha = pull.head?.sha;
    if (!headSha) throw new Error("GitHub API did not return the pull request head SHA");
    const baseSha = pull.base?.sha;
    if (!baseSha) throw new Error("GitHub API did not return the pull request base SHA");
    const baseRefName = pull.base?.ref;
    if (headSha !== eventHeadSha) {
      throw new Error(`pull request head mismatch: event ${eventHeadSha}, API ${headSha}`);
    }
    const changedFiles = pull.changed_files;
    if (!Number.isInteger(changedFiles) || changedFiles < 0) throw new Error("GitHub API did not return a valid changed-file count");
    if (changedFiles > MAX_COMPARE_FILES) {
      throw new Error(`incomplete PR data: ${changedFiles} changed files exceeds the ${MAX_COMPARE_FILES} the comparison API can read; split the PR`);
    }

    const [comparison, statuses, checkRuns, reviews] = await Promise.all([
      apiGet(`${root}/compare/${baseSha}...${headSha}?per_page=100&page=1`, token),
      apiGetAll(`${root}/commits/${headSha}/statuses`, token),
      apiGetCheckRuns(`${root}/commits/${headSha}/check-runs?filter=latest`, token),
      apiGetAll(`${root}/pulls/${pullNumber}/reviews`, token),
    ]);
    const files = comparison?.files;
    if (!Array.isArray(files) || files.length !== changedFiles) {
      throw new Error(`incomplete PR data: comparison returned ${Array.isArray(files) ? files.length : 0}/${changedFiles} changed files`);
    }
    const current = await apiGet(`${root}/pulls/${pullNumber}`, token);
    if (current.head?.sha !== headSha || current.base?.sha !== baseSha || current.base?.ref !== baseRefName) {
      throw new Error("PR head changed while it was being read; the run for the new revision must report its status");
    }

    const repositoryOwner = repository.split("/")[0];
    const result = evaluateSecurityReviewGate({ changedFiles: files, headSha, baseRefName, checkRuns, statuses, reviews, repositoryOwner });
    if (result.passed || attempt >= pollAttempts) return { ...result, headSha, sensitiveFiles: result.sensitiveFiles };
    await sleep(pollIntervalMs);
  }
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  const apiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!token || !repository || !eventPath) throw new Error("GITHUB_TOKEN, GITHUB_REPOSITORY, and GITHUB_EVENT_PATH are required");

  const event = JSON.parse(await readFile(eventPath, "utf8"));
  const expectedHeadSha = process.env.SECURITY_REVIEW_HEAD_SHA;
  if (!expectedHeadSha) throw new Error("SECURITY_REVIEW_HEAD_SHA is required");
  const waitSeconds = Number(process.env.SECURITY_REVIEW_WAIT_SECONDS ?? 0);
  const pollSeconds = Number(process.env.SECURITY_REVIEW_POLL_SECONDS ?? 15);
  const pollAttempts = Number.isFinite(waitSeconds) && waitSeconds > 0 && Number.isFinite(pollSeconds) && pollSeconds > 0
    ? Math.ceil(waitSeconds / pollSeconds)
    : 0;
  const result = await runSecurityReviewGate({
    event,
    apiUrl,
    repository,
    token,
    expectedHeadSha,
    pollAttempts,
    pollIntervalMs: pollSeconds * 1000,
  });
  console.log(result.reason);
  if (!result.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

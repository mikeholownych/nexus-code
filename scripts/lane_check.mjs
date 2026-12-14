#!/usr/bin/env node
// Lane check for pull requests (CONTRIBUTING.md, "Choose the contribution lane").
//
// Classifies each changed path by `.github/contribution-lanes.json`, fails a PR from anyone other than a listed
// maintainer or exempt bot that touches a maintainer-owned or unclassified path, or whose commits lack a DCO sign-off,
// and reports the lane labels to apply. It reads only the PR's file list, commit messages and author from the GitHub
// API; it never checks out or executes PR code. Second-review evidence is not checked here (see the GOV-1
// security-review-gate).
//
// Usage: node scripts/lane_check.mjs --repo <owner/name> --pr <number> [--lanes <file>] [--apply-labels] [--report-status]
// Needs GITHUB_TOKEN with read access to pull requests; --apply-labels needs issues: write, and --report-status needs
// statuses: write. --report-status sets the commit status STATUS_CONTEXT on the PR head, which a ruleset can require:
// it is written by base-branch code from a pull_request_target run, so a PR cannot change what it checks.
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

export const STATUS_CONTEXT = "lane-check / ownership";
export const MAX_COMPARE_FILES = 300;
const DEFAULT_LANES = fileURLToPath(new URL("../.github/contribution-lanes.json", import.meta.url));

/** Converts a lane-file glob to an anchored RegExp: `**` spans segments, `*` and `?` stay within one, `{a,b}` alternates. */
export function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end < 0) throw new Error(`unclosed brace in glob: ${glob}`);
      out += `(?:${glob.slice(i + 1, end).split(",").map((alt) => globToRegExp(alt).source.slice(1, -1)).join("|")})`;
      i = end;
    } else {
      out += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

function normalize(p) {
  return String(p).replaceAll("\\", "/").replace(/^\.\//, "");
}

/** Validates and compiles the lane file. */
export function compileLanes(config) {
  if (config?.schema !== "nexus.contribution-lanes.v1") throw new Error("unsupported lane file schema");
  const compile = (globs) => globs.map((g) => ({ glob: g, re: globToRegExp(g) }));
  return {
    maintainers: new Set(config.maintainers ?? []),
    exemptBots: new Set(config.exemptBots ?? []),
    maintainerOwned: compile(config.maintainerOwned ?? []),
    lanes: (config.lanes ?? []).map((lane) => ({ ...lane, matchers: compile(lane.paths ?? []) })),
  };
}

/** Labels this checker owns: every lane label plus needs-proposal. Other labels are never touched. */
export function managedLabels(compiled) {
  return new Set([...compiled.lanes.map((lane) => lane.label).filter(Boolean), "needs-proposal"]);
}

/** The labels to add and remove so the PR carries exactly `wanted` among the managed labels. */
export function labelChanges(current, wanted, managed) {
  const have = new Set(current.filter((name) => managed.has(name)));
  const want = new Set(wanted);
  return { add: [...want].filter((name) => !have.has(name)).sort(), remove: [...have].filter((name) => !want.has(name)).sort() };
}

/** The lane a path belongs to: "maintainer-owned", a lane id, or "unclassified". First match wins. */
export function laneOf(filePath, compiled) {
  const p = normalize(filePath);
  if (compiled.maintainerOwned.some((m) => m.re.test(p))) return { id: "maintainer-owned" };
  for (const lane of compiled.lanes) if (lane.matchers.some((m) => m.re.test(p))) return lane;
  return { id: "unclassified" };
}

const SIGNED_OFF = /^Signed-off-by: .+ <[^<>\s]+@[^<>\s]+>\s*$/m;

/**
 * files: [{ filename, previous_filename? }]; commits: [{ sha, message, parents? }]; author: PR author login.
 * Renamed files are classified at both names, so moving a protected file does not escape its lane.
 */
export function classify({ files, commits, author, compiled }) {
  const exempt = compiled.maintainers.has(author) || compiled.exemptBots.has(author);
  const lanes = new Set();
  const labels = new Set();
  const violations = [];
  let needsProposal = false;
  for (const file of files) {
    for (const name of [file.filename, file.previous_filename].filter(Boolean)) {
      const lane = laneOf(name, compiled);
      if (lane.id === "maintainer-owned" || lane.id === "unclassified") {
        lanes.add(lane.id);
        if (!exempt) violations.push({ path: normalize(name), reason: lane.id === "maintainer-owned" ? "maintainer-owned path" : "path is in no contribution lane" });
        continue;
      }
      lanes.add(lane.id);
      if (lane.label) labels.add(lane.label);
      if (lane.needsProposal) needsProposal = true;
    }
  }
  if (needsProposal) labels.add("needs-proposal");
  const dcoMissing = exempt
    ? []
    : commits.filter((c) => !SIGNED_OFF.test(c.message ?? "")).map((c) => c.sha);
  return {
    author,
    exempt,
    lanes: [...lanes].sort(),
    labels: [...labels].sort(),
    needsProposal,
    violations,
    dcoMissing,
    ok: violations.length === 0 && dcoMissing.length === 0,
  };
}

async function api(token, url, init = {}, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    ...init,
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28", ...init.headers },
  });
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${new URL(url).pathname} failed with HTTP ${response.status}`);
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

async function paged(token, url, fetchImpl) {
  const items = [];
  for (let page = 1; ; page++) {
    const batch = await api(token, `${url}${url.includes("?") ? "&" : "?"}per_page=100&page=${page}`, {}, fetchImpl);
    if (!Array.isArray(batch)) throw new Error("unexpected API response shape");
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

function parseArgs(argv) {
  const args = { lanes: DEFAULT_LANES, applyLabels: false, reportStatus: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") args.repo = argv[++i];
    else if (a === "--pr") args.pr = Number(argv[++i]);
    else if (a === "--lanes") args.lanes = argv[++i];
    else if (a === "--report-status") args.reportStatus = true;
    else if (a === "--apply-labels") args.applyLabels = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(args.repo ?? "") || !Number.isInteger(args.pr) || args.pr <= 0) throw new Error("--repo <owner/name> and --pr <number> are required");
  return args;
}

/**
 * Runs the check against the GitHub API. Returns the exit code: 0 ok, 1 violations. Throws when it cannot run.
 * It never reports success for data it could not fully read or that no longer matches the PR head: GitHub caps the
 * comparison's file list at 300, and a push between requests changes what the PR number returns.
 */
export async function runCli(argv, { token, fetchImpl = fetch, log = console.log, error = console.error } = {}) {
  const args = parseArgs(argv);
  if (!token) throw new Error("GITHUB_TOKEN is required");
  const call = (url, init) => api(token, url, init, fetchImpl);
  const compiled = compileLanes(JSON.parse(readFileSync(args.lanes, "utf8")));
  const base = `https://api.github.com/repos/${args.repo}`;
  const pr = await call(`${base}/pulls/${args.pr}`);
  const headSha = pr.head?.sha;
  const postStatus = (state, description) =>
    call(`${base}/statuses/${headSha}`, {
      method: "POST",
      body: JSON.stringify({ state, context: STATUS_CONTEXT, description: description.slice(0, 140) }),
      headers: { "content-type": "application/json" },
    });
  let result;
  try {
    // Files and commits come from a comparison pinned to the PR's base and head SHAs, never from the PR's own file
    // and commit lists, which follow the branch: a force-push away and back during the reads (H1 -> H2 -> H1) could
    // otherwise mix H2's files or commit pages into a status for H1. Every page names both SHAs. A comparison lists
    // at most 300 files, so a larger PR fails closed.
    if (!(pr.changed_files <= MAX_COMPARE_FILES)) throw new Error(`incomplete PR data: ${pr.changed_files} changed files exceeds the ${MAX_COMPARE_FILES} the check can read; split the PR`);
    const compareUrl = `${base}/compare/${pr.base?.sha}...${headSha}`;
    const first = await call(`${compareUrl}?per_page=100&page=1`);
    // Files and commits paginate together: a PR of 101 to 300 files needs the later pages for its files too.
    const files = Array.isArray(first?.files) ? [...first.files] : [];
    const rawCommits = [...(first?.commits ?? [])];
    for (let page = 2; (rawCommits.length < (first?.total_commits ?? 0) || files.length < pr.changed_files) && page <= 100; page++) {
      const next = await call(`${compareUrl}?per_page=100&page=${page}`);
      const nextFiles = Array.isArray(next?.files) ? next.files : [];
      const nextCommits = Array.isArray(next?.commits) ? next.commits : [];
      if (nextFiles.length === 0 && nextCommits.length === 0) break;
      files.push(...nextFiles);
      rawCommits.push(...nextCommits);
    }
    if (files.length !== pr.changed_files || rawCommits.length !== pr.commits || first?.total_commits !== pr.commits) {
      throw new Error(`incomplete PR data: ${files.length}/${pr.changed_files} files, ${rawCommits.length}/${pr.commits} commits`);
    }
    const current = await call(`${base}/pulls/${args.pr}`);
    // The comparison is pinned to headSha, so it must list headSha; the API does not promise it comes last.
    if (current.head?.sha !== headSha || !rawCommits.some((c) => c.sha === headSha)) {
      throw new Error("the PR head changed while it was being read; the run for the new head reports its status");
    }
    const commits = rawCommits.map((c) => ({ sha: c.sha, message: c.commit?.message, parents: c.parents }));
    result = classify({ files, commits, author: pr.user?.login, compiled });
  } catch (cause) {
    if (args.reportStatus && headSha && !/head changed/.test(cause.message)) await postStatus("error", `Lane check could not run: ${cause.message}`);
    throw cause;
  }
  log(JSON.stringify(result, null, 2));
  if (args.reportStatus) {
    await postStatus(
      result.ok ? "success" : "failure",
      result.ok
        ? `Lanes: ${result.lanes.join(", ") || "none"}`
        : `${result.violations.length} path(s) outside the author's lanes; ${result.dcoMissing.length} commit(s) without sign-off`,
    );
  }
  if (args.applyLabels) {
    const currentLabels = (await paged(token, `${base}/issues/${args.pr}/labels`, fetchImpl)).map((label) => label.name);
    const { add, remove } = labelChanges(currentLabels, result.labels, managedLabels(compiled));
    for (const name of remove) await call(`${base}/issues/${args.pr}/labels/${encodeURIComponent(name)}`, { method: "DELETE" });
    if (add.length) await call(`${base}/issues/${args.pr}/labels`, { method: "POST", body: JSON.stringify({ labels: add }), headers: { "content-type": "application/json" } });
  }
  for (const v of result.violations) error(`::error file=${v.path}::${v.reason}; see CONTRIBUTING.md, "Choose the contribution lane"`);
  for (const sha of result.dcoMissing) error(`::error::commit ${sha.slice(0, 12)} has no Signed-off-by line; sign off with git commit -s (CONTRIBUTING.md, "Licensing and sign-off")`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2), { token: process.env.GITHUB_TOKEN }).then((code) => process.exit(code), (error) => {
    console.error(`lane check could not run: ${error.message}`);
    process.exit(2);
  });
}

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { classify, compileLanes, globToRegExp, labelChanges, laneOf, managedLabels, runCli, STATUS_CONTEXT } from "../../scripts/lane_check.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const lanesFile = new URL("../../.github/contribution-lanes.json", import.meta.url);
const compiled = compileLanes(JSON.parse(fs.readFileSync(lanesFile, "utf8")));

const signed = (sha: string) => ({ sha, message: `fix: example\n\nSigned-off-by: Example Person <person@example.test>`, parents: [{}] });
const unsigned = (sha: string) => ({ sha, message: "fix: example", parents: [{}] });
const run = (paths: Array<string | { filename: string; previous_filename?: string }>, author = "example-contributor", commits = [signed("a1")]) =>
  classify({ files: paths.map((p) => (typeof p === "string" ? { filename: p } : p)), commits, author, compiled });

test("globs: ** spans segments, * and ? stay within one, braces alternate", () => {
  assert.ok(globToRegExp("docs/**").test("docs/a/b/c.md"));
  assert.ok(globToRegExp("cli/test/**").test("cli/test/x.test.ts"));
  assert.ok(!globToRegExp("cli/src/*.ts").test("cli/src/core/x.ts"));
  assert.ok(globToRegExp("cli/src/core/plugin_*.ts").test("cli/src/core/plugin_install.ts"));
  assert.ok(globToRegExp("README.*.md").test("README.zh-CN.md"));
  assert.ok(!globToRegExp("README.*.md").test("README.md"));
  assert.ok(globToRegExp("{docs,examples}/**").test("examples/hooks/run.sh"));
  assert.ok(globToRegExp("a?.md").test("ab.md") && !globToRegExp("a?.md").test("a/.md"));
});

test("every tracked file is in a lane or maintainer-owned, and every glob matches a tracked file", () => {
  const files = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(files.filter((f) => laneOf(f, compiled).id === "unclassified"), []);
  const globs = [...compiled.maintainerOwned, ...compiled.lanes.flatMap((l: { matchers: Array<{ glob: string; re: RegExp }> }) => l.matchers)];
  assert.deepEqual(globs.filter((m) => !files.some((f) => m.re.test(f))).map((m) => m.glob), []);
});

test("first match wins: maintainer-owned paths beat any lane", () => {
  assert.equal(laneOf("LICENSE-APACHE", compiled).id, "maintainer-owned");
  assert.equal(laneOf("cli/test/fixtures/ceri/case.json", compiled).id, "maintainer-owned");
  assert.equal(laneOf("cli/test/example.test.ts", compiled).id, "tests");
  assert.equal(laneOf("docs/v1.4.0/SDK.md", compiled).id, "maintainer-owned");
  assert.equal(laneOf("docs/USER_MANUAL.md", compiled).id, "docs");
  assert.equal(laneOf("cli/src/providers.pins.json", compiled).id, "maintainer-owned");
  assert.equal(laneOf("cli/src/providers.catalog.json", compiled).id, "provider");
  assert.equal(laneOf("cli/src/sandbox.ts", compiled).id, "security-boundary");
  assert.equal(laneOf("cli/src/worktrunk/merge.ts", compiled).id, "security-boundary");
  assert.equal(laneOf("core/LICENSE", compiled).id, "maintainer-owned");
  assert.equal(laneOf("cli/src/tui.ts", compiled).id, "code");
  assert.equal(laneOf("cli/src/plugins/plugin_worker.ts", compiled).id, "security-boundary");
  assert.equal(laneOf("cli/test/providers_catalog.test.ts", compiled).id, "tests");
  assert.equal(laneOf("./README.zh-CN.md", compiled).id, "docs");
});

test("a contributor docs PR passes and is labelled", () => {
  const r = run(["docs/USER_MANUAL.md", "examples/hooks/README.md"]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.labels, ["lane:docs"]);
  assert.equal(r.needsProposal, false);
});

test("a contributor may not touch maintainer-owned paths, including the review configuration", () => {
  for (const p of [".github/workflows/ci.yml", ".github/contribution-lanes.json", ".coderabbit.yaml", "REVIEW.md", "scripts/lane_check.mjs", "cli/src/providers.generated.json", "cli/.env.local", "core/LICENSE-APACHE"]) {
    const r = run([p]);
    assert.equal(r.ok, false, p);
    assert.deepEqual(r.violations, [{ path: p, reason: "maintainer-owned path" }], p);
  }
});

test("security-boundary paths are allowed but labelled as needing a proposal", () => {
  const r = run(["cli/src/core/egress_policy.ts", "cli/test/egress_policy.test.ts"]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.labels, ["lane:security-boundary", "lane:tests", "needs-proposal"]);
  assert.equal(r.needsProposal, true);
});

test("a rename is checked at both names, so moving a protected file out does not escape", () => {
  const r = run([{ filename: "docs/moved.yml", previous_filename: ".github/workflows/release.yml" }]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.violations.map((v: { path: string }) => v.path), [".github/workflows/release.yml"]);
});

test("a path in no lane fails for a contributor", () => {
  const r = run(["notes.txt"]);
  assert.deepEqual(r.violations, [{ path: "notes.txt", reason: "path is in no contribution lane" }]);
});

test("DCO: every unsigned contributor commit fails, merge commits included", () => {
  const unsignedMerge = { sha: "m1", message: "Merge branch", parents: [{}, {}] };
  const signedMerge = { sha: "m2", message: "Merge branch\n\nSigned-off-by: Example Person <person@example.test>", parents: [{}, {}] };
  const r = run(["docs/USER_MANUAL.md"], "example-contributor", [signed("a1"), unsigned("b2"), unsignedMerge, signedMerge]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.dcoMissing, ["b2", "m1"]);
  assert.equal(run(["docs/x.md"], "example-contributor", [{ sha: "c3", message: "x\n\nSigned-off-by: no email", parents: [{}] }]).dcoMissing.length, 1);
});

test("the maintainer and Dependabot are exempt from ownership and DCO, but still labelled", () => {
  for (const author of ["mikeholownych", "dependabot[bot]"]) {
    const r = run([".github/workflows/ci.yml", "cli/src/sandbox.ts"], author, [unsigned("d4")]);
    assert.equal(r.ok, true, author);
    assert.equal(r.exempt, true);
    assert.deepEqual(r.labels, ["lane:security-boundary", "needs-proposal"]);
  }
  assert.equal(run([".github/workflows/ci.yml"], "mikeholownych-imitation").ok, false);
});

type Call = { method: string; path: string; body?: unknown };
type RawCommit = { sha: string; commit: { message: string }; parents: unknown[] };

const signedMessage = "x\n\nSigned-off-by: Example Person <person@example.test>";

function fakeGitHub(opts: { files: Array<{ filename: string }>; author: string; commits?: RawCommit[]; labels?: string[]; changedFiles?: number; commitCount?: number; headAfter?: string }) {
  const head = "f".repeat(40);
  const commits = opts.commits ?? [{ sha: head, commit: { message: "x" }, parents: [{}] }];
  const calls: Call[] = [];
  let prReads = 0;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url: string, init: { method?: string; body?: string } = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    calls.push({ method, path: u.pathname + u.search, body: init.body ? JSON.parse(init.body) : undefined });
    const page = Number(u.searchParams.get("page"));
    const perPage = Number(u.searchParams.get("per_page") || 100);
    if (u.pathname.endsWith("/pulls/7")) {
      prReads++;
      const sha = prReads > 1 && opts.headAfter ? opts.headAfter : head;
      return json({ user: { login: opts.author }, head: { sha }, base: { sha: "b".repeat(40) }, changed_files: opts.changedFiles ?? opts.files.length, commits: opts.commitCount ?? commits.length });
    }
    if (u.pathname.includes("/compare/")) {
      return json({ files: opts.files.slice((page - 1) * perPage, page * perPage), total_commits: commits.length, commits: commits.slice((page - 1) * perPage, page * perPage) });
    }
    // The branch-following PR lists stand for a different head (H2): signed, docs-only. They must never be used.
    if (u.pathname.endsWith("/pulls/7/files")) return json([{ filename: "docs/branch-moved.md" }]);
    if (u.pathname.endsWith("/pulls/7/commits")) return json(page === 1 ? [{ sha: "2".repeat(40), commit: { message: signedMessage }, parents: [{}] }] : []);
    if (u.pathname.endsWith("/issues/7/labels") && method === "GET") return json(page === 1 ? (opts.labels ?? []).map((name) => ({ name })) : []);
    if (method === "DELETE") return new Response(null, { status: 200 });
    return json({});
  };
  return { calls, fetchImpl, head };
}

const quiet = { log: () => {}, error: () => {} };

test("runCli reads files at the head SHA, sets the ownership status on the head, then reconciles labels", async () => {
  const files = Array.from({ length: 150 }, (_, i) => ({ filename: `docs/page-${i}.md` }));
  files.push({ filename: ".github/workflows/ci.yml" });
  const gh = fakeGitHub({ files, author: "example-contributor", labels: ["lane:security-boundary", "needs-proposal", "bug"] });
  const errors: string[] = [];
  const code = await runCli(["--repo", "example/repo", "--pr", "7", "--apply-labels", "--report-status"], { token: "t", fetchImpl: gh.fetchImpl, log: () => {}, error: (m: string) => errors.push(m) });
  assert.equal(code, 1);
  assert.ok(gh.calls.some((c) => c.path === `/repos/example/repo/compare/${"b".repeat(40)}...${gh.head}?per_page=100&page=1`), "files and commits read from a comparison pinned to the head SHA");
  assert.ok(!gh.calls.some((c) => c.path.includes("/pulls/7/files") || c.path.includes("/pulls/7/commits")), "the branch-following PR lists are not used");
  const writes = gh.calls.filter((c) => c.method !== "GET");
  assert.equal(writes[0].path, `/repos/example/repo/statuses/${gh.head}`);
  assert.deepEqual({ state: (writes[0].body as { state: string }).state, context: (writes[0].body as { context: string }).context }, { state: "failure", context: STATUS_CONTEXT });
  assert.deepEqual(writes.filter((c) => c.method === "DELETE").map((c) => decodeURIComponent(c.path.split("/").at(-1)!)), ["lane:security-boundary", "needs-proposal"]);
  assert.deepEqual(writes.filter((c) => c.method === "POST" && c.path.endsWith("/labels")).map((c) => c.body), [{ labels: ["lane:docs"] }]);
  assert.ok(errors.some((e) => e.includes(".github/workflows/ci.yml")));
  assert.ok(errors.some((e) => e.includes("Signed-off-by")));
});

test("labelChanges touches only managed labels, including when none are wanted", () => {
  const managed = managedLabels(compiled);
  assert.deepEqual(labelChanges(["lane:code", "bug", "needs-proposal"], [], managed), { add: [], remove: ["lane:code", "needs-proposal"] });
  assert.deepEqual(labelChanges(["bug"], ["lane:docs"], managed), { add: ["lane:docs"], remove: [] });
});

test("runCli fails closed and reports an error status when GitHub truncates the file or commit list", async () => {
  for (const extra of [{ changedFiles: 301 }, { changedFiles: 2 }, { commitCount: 2 }]) {
    const gh = fakeGitHub({ files: [{ filename: "docs/a.md" }], author: "example-contributor", ...extra });
    await assert.rejects(runCli(["--repo", "example/repo", "--pr", "7", "--report-status"], { token: "t", fetchImpl: gh.fetchImpl, ...quiet }), /incomplete PR data/);
    const status = gh.calls.find((c) => c.path.includes("/statuses/"));
    assert.equal((status?.body as { state: string }).state, "error");
  }
});

test("runCli classifies the head's own files after a force-push away and back (H1 -> H2 -> H1)", async () => {
  // H1 touches a protected path. While the run reads, the branch briefly points at a docs-only H2, so the PR file
  // list (which follows the branch) would return H2's files, then the branch returns to H1. The comparison pinned to
  // H1 must decide.
  const gh = fakeGitHub({ files: [{ filename: ".github/workflows/ci.yml" }], author: "example-contributor", commits: [{ sha: "f".repeat(40), commit: { message: signedMessage }, parents: [{}] }] });
  const code = await runCli(["--repo", "example/repo", "--pr", "7", "--report-status"], { token: "t", fetchImpl: gh.fetchImpl, ...quiet });
  assert.equal(code, 1);
  const status = gh.calls.find((c) => c.path.includes("/statuses/"));
  assert.equal((status?.body as { state: string }).state, "failure");
});

test("runCli reads every commit page at the head SHA (H1 -> H2 -> H1 across 150 commits)", async () => {
  // H1 has 150 commits; the third is unsigned. A branch-following commit list could return H2's pages, which are all
  // signed. Every page must come from the comparison pinned to H1.
  const head = "f".repeat(40);
  const commits: RawCommit[] = Array.from({ length: 150 }, (_, i) => ({ sha: i === 149 ? head : String(i).padStart(40, "c"), commit: { message: i === 2 ? "unsigned" : signedMessage }, parents: [{}] }));
  const gh = fakeGitHub({ files: [{ filename: "docs/a.md" }], author: "example-contributor", commits });
  const code = await runCli(["--repo", "example/repo", "--pr", "7", "--report-status"], { token: "t", fetchImpl: gh.fetchImpl, ...quiet });
  assert.equal(code, 1);
  assert.equal((gh.calls.find((c) => c.path.includes("/statuses/"))?.body as { state: string }).state, "failure");
  const pages = gh.calls.filter((c) => c.path.includes(`...${head}?per_page=100&page=`)).map((c) => c.path.split("page=").at(-1));
  assert.deepEqual(pages, ["1", "2"]);
  assert.ok(!gh.calls.some((c) => c.path.includes("/pulls/7/commits")));
});

test("runCli posts no status when the head moves while it reads the PR", async () => {
  const gh = fakeGitHub({ files: [{ filename: "docs/a.md" }], author: "example-contributor", headAfter: "e".repeat(40) });
  await assert.rejects(runCli(["--repo", "example/repo", "--pr", "7", "--report-status"], { token: "t", fetchImpl: gh.fetchImpl, ...quiet }), /head changed/);
  assert.equal(gh.calls.filter((c) => c.path.includes("/statuses/")).length, 0);
});

test("runCli rejects missing arguments and a missing token", async () => {
  await assert.rejects(runCli(["--repo", "example/repo"], { token: "t" }), /required/);
  await assert.rejects(runCli(["--repo", "example/repo", "--pr", "7"], { token: undefined }), /GITHUB_TOKEN/);
});

test("runCli reads every file page of a PR over 100 files, and accepts a head commit that is not last", async () => {
  const files = Array.from({ length: 150 }, (_, i) => ({ filename: `docs/f${i}.md` }));
  const gh = fakeGitHub({ files, author: "example-contributor", commits: [{ sha: "f".repeat(40), commit: { message: signedMessage }, parents: [{}] }] });
  assert.equal(await runCli(["--repo", "example/repo", "--pr", "7"], { token: "t", fetchImpl: gh.fetchImpl, ...quiet }), 0);
  assert.deepEqual(gh.calls.filter((c) => c.path.includes("/compare/")).map((c) => c.path.split("page=").at(-1)), ["1", "2"]);
  const head = "f".repeat(40);
  const reordered: RawCommit[] = [{ sha: head, commit: { message: signedMessage }, parents: [{}] }, { sha: "a".repeat(40), commit: { message: signedMessage }, parents: [{}] }];
  const merged = fakeGitHub({ files: [{ filename: "docs/a.md" }], author: "example-contributor", commits: reordered });
  assert.equal(await runCli(["--repo", "example/repo", "--pr", "7"], { token: "t", fetchImpl: merged.fetchImpl, ...quiet }), 0);
});

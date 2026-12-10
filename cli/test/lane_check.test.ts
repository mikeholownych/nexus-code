import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { classify, compileLanes, globToRegExp, laneOf, runCli, STATUS_CONTEXT } from "../../scripts/lane_check.mjs";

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
  assert.equal(laneOf("cli/test/fixtures/ceri/case.json", compiled).id, "maintainer-owned");
  assert.equal(laneOf("cli/test/example.test.ts", compiled).id, "tests");
  assert.equal(laneOf("docs/v1.4.0/SDK.md", compiled).id, "maintainer-owned");
  assert.equal(laneOf("docs/USER_MANUAL.md", compiled).id, "docs");
  assert.equal(laneOf("cli/src/providers.pins.json", compiled).id, "maintainer-owned");
  assert.equal(laneOf("cli/src/providers.catalog.json", compiled).id, "provider");
  assert.equal(laneOf("cli/src/sandbox.ts", compiled).id, "security-boundary");
  assert.equal(laneOf("cli/src/worktrunk/merge.ts", compiled).id, "security-boundary");
  assert.equal(laneOf("cli/src/tui.ts", compiled).id, "code");
  assert.equal(laneOf("cli/src/plugins/plugin_worker.ts", compiled).id, "security-boundary");
  assert.equal(laneOf("cli/test/providers_catalog.test.ts", compiled).id, "provider");
  assert.equal(laneOf("./README.zh-CN.md", compiled).id, "docs");
});

test("a contributor docs PR passes and is labelled", () => {
  const r = run(["docs/USER_MANUAL.md", "examples/hooks/README.md"]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.labels, ["lane:docs"]);
  assert.equal(r.needsProposal, false);
});

test("a contributor may not touch maintainer-owned paths, including the review configuration", () => {
  for (const p of [".github/workflows/ci.yml", ".github/contribution-lanes.json", ".coderabbit.yaml", "REVIEW.md", "scripts/lane_check.mjs", "cli/src/providers.generated.json"]) {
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

test("DCO: unsigned contributor commits fail; merge commits are skipped", () => {
  const merge = { sha: "m1", message: "Merge branch", parents: [{}, {}] };
  const r = run(["docs/USER_MANUAL.md"], "example-contributor", [signed("a1"), unsigned("b2"), merge]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.dcoMissing, ["b2"]);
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

function fakeGitHub(files: Array<{ filename: string }>, author: string) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url: string, init: { method?: string; body?: string } = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    calls.push({ method, path: u.pathname + u.search, body: init.body ? JSON.parse(init.body) : undefined });
    if (u.pathname.endsWith("/pulls/7")) return json({ user: { login: author }, head: { sha: "f".repeat(40) } });
    const page = Number(u.searchParams.get("page"));
    if (u.pathname.endsWith("/pulls/7/files")) return json(files.slice((page - 1) * 100, page * 100));
    if (u.pathname.endsWith("/pulls/7/commits")) return json(page === 1 ? [{ sha: "a1", commit: { message: "x" }, parents: [{}] }] : []);
    return json({});
  };
  return { calls, fetchImpl };
}

test("runCli pages through files, sets the ownership status on the head, then labels", async () => {
  const files = Array.from({ length: 150 }, (_, i) => ({ filename: `docs/page-${i}.md` }));
  files.push({ filename: ".github/workflows/ci.yml" });
  const gh = fakeGitHub(files, "example-contributor");
  const errors: string[] = [];
  const code = await runCli(["--repo", "example/repo", "--pr", "7", "--apply-labels", "--report-status"], { token: "t", fetchImpl: gh.fetchImpl, log: () => {}, error: (m: string) => errors.push(m) });
  assert.equal(code, 1);
  assert.ok(gh.calls.some((c) => c.path.includes("/files") && c.path.includes("page=2")), "second page of files fetched");
  const posts = gh.calls.filter((c) => c.method === "POST");
  assert.equal(posts[0].path, `/repos/example/repo/statuses/${"f".repeat(40)}`);
  assert.deepEqual({ state: (posts[0].body as { state: string }).state, context: (posts[0].body as { context: string }).context }, { state: "failure", context: STATUS_CONTEXT });
  assert.equal(posts[1].path, "/repos/example/repo/issues/7/labels");
  assert.deepEqual(posts[1].body, { labels: ["lane:docs"] });
  assert.ok(errors.some((e) => e.includes(".github/workflows/ci.yml")));
  assert.ok(errors.some((e) => e.includes("a1") && e.includes("Signed-off-by")));
});

test("runCli rejects missing arguments and a missing token", async () => {
  await assert.rejects(runCli(["--repo", "example/repo"], { token: "t" }), /required/);
  await assert.rejects(runCli(["--repo", "example/repo", "--pr", "7"], { token: undefined }), /GITHUB_TOKEN/);
});

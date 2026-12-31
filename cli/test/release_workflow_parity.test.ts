import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { checkPublishGuard } from "../../scripts/check_npm_publish_guard.mjs";
import { fileURLToPath } from "node:url";

// The release job runs the same CLI suite as CI, including evaluator tests that need the
// pinned toolchains and sandbox. rc.12's release failed with "go: command not found"
// because release.yml lacked steps that ci.yml had; keep the two environments aligned.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (name: string) => fs.readFileSync(path.join(root, ".github/workflows", name), "utf8");

const REQUIRED_EVALUATOR_SETUP = [
  "go-version: '1.22.12'",
  "run: bash scripts/install-evaluator-toolchains.sh",
  "run: bash scripts/ensure-ci-bubblewrap.sh",
  "run: bash scripts/ensure-ci-user-cgroups.sh",
  'echo "NEXUS_EVAL_TEST_WORKSPACE_ROOT=$root" >> "$GITHUB_ENV"',
  'echo "NEXUS_EVAL_TEST_RUNTIME_ROOT=$runtime_root" >> "$GITHUB_ENV"',
  "sudo install -o root -g root -m 0755 \"$node_runtime\" /usr/bin/node",
];
const RETIRED_RUNNER_TRIM_STEP = "bash scripts/ci-trim-runner-image.sh";

function jobSection(workflow: string, name: string): string {
  const marker = `\n  ${name}:`;
  const start = workflow.indexOf(marker);
  assert.notEqual(start, -1, `workflow defines the ${name} job`);
  const bodyStart = start + marker.length;
  const remaining = workflow.slice(bodyStart);
  const nextJob = remaining.search(/\n  [a-zA-Z0-9_-]+:/);
  return nextJob === -1 ? remaining : remaining.slice(0, nextJob);
}

// A job that runs the whole suite in one step (`npm --prefix cli test`), and CI's shard leg, which runs one
// shard of the same suite (`npm run test:cli -- --shard=K/N`). The suite step of each needs the same environment.
const WHOLE_SUITE = "run: npm --prefix cli test";
const SHARD_SUITE = /npm --prefix cli run test:cli -- --shard=\$\{\{ matrix\.shard \}\}\/(\d+) /;

function suiteStep(job: string, jobName: string): { position: number; timeoutMinutes: number } {
  const whole = job.indexOf(WHOLE_SUITE);
  const shard = SHARD_SUITE.exec(job);
  assert.ok(whole >= 0 || shard, `${jobName} runs the CLI suite`);
  const position = whole >= 0 ? whole : shard!.index;
  // The step-level bound is the last `timeout-minutes` before the command, inside the same step.
  const stepStart = job.lastIndexOf("\n      - ", position);
  const bound = /^ {8}timeout-minutes: (\d+)$/m.exec(job.slice(stepStart, position));
  assert.ok(bound, `${jobName} bounds the CLI suite step so a hung test process fails the job`);
  return { position, timeoutMinutes: Number(bound[1]) };
}

test("every job that runs the CLI suite prepares the same evaluator environment first and bounds the suite step", () => {
  const ci = read("ci.yml");
  const release = read("release.yml");
  const jobs = [
    ["CI shard leg", jobSection(ci, "test-shard"), "shard"],
    ["release package", jobSection(release, "package"), "whole"],
  ] as const;

  for (const [jobName, job, kind] of jobs) {
    assert.ok(
      !job.includes(RETIRED_RUNNER_TRIM_STEP),
      `${jobName} does not invoke the retired runner trim script`,
    );
    assert.equal(job.includes(WHOLE_SUITE), kind === "whole", `${jobName} runs the ${kind === "whole" ? "whole suite in one step" : "suite by shard"}`);
    const suite = suiteStep(job, jobName);
    if (kind === "whole") assert.equal(suite.timeoutMinutes, 90, `${jobName} bounds the whole suite to 90 minutes`);
    else assert.ok(suite.timeoutMinutes <= 45, `${jobName} bounds a shard no more loosely than the whole suite`);
    const positions = REQUIRED_EVALUATOR_SETUP.map((step) => {
      const position = job.indexOf(step);
      assert.ok(position >= 0, `${jobName} includes required evaluator setup: ${step}`);
      assert.ok(position < suite.position, `${jobName} runs evaluator setup before the CLI suite: ${step}`);
      return position;
    });
    for (let index = 1; index < positions.length; index += 1) {
      assert.ok(positions[index - 1] < positions[index], `${jobName} preserves evaluator setup order`);
    }
  }
});

test("the CI shard legs and the gates job together run what `npm --prefix cli test` runs, on both Node versions", () => {
  // release.yml runs `npm --prefix cli test`. CI's test-matrix checks must stand for the same commands.
  const scripts = JSON.parse(fs.readFileSync(path.join(root, "cli/package.json"), "utf8")).scripts;
  assert.equal(scripts.test, "npm run test:cli && npm run test:scope", "the suite is exactly test:cli then test:scope");
  assert.equal(scripts["test:cli"], "node scripts/test_shards.mjs", "test:cli is the sharding runner, which runs every file when no shard is named");

  const ci = read("ci.yml");
  const shard = jobSection(ci, "test-shard");
  const gates = jobSection(ci, "test-gates");
  const nodes = /^ {8}node: \[22, 24\]$/m;
  assert.match(shard, nodes, "shard legs run on Node 22 and 24");
  assert.match(gates, nodes, "the gates run on Node 22 and 24");
  assert.match(shard, /^ {6}fail-fast: false/m, "one failing leg does not cancel the others");

  // The matrix must list every index 1..N of the N in --shard=K/N, or part of the suite would never run.
  const total = Number(SHARD_SUITE.exec(shard)?.[1]);
  const listed = /^ {8}shard: \[([\d, ]+)\]$/m.exec(shard)?.[1].split(",").map((value) => Number(value.trim()));
  assert.deepEqual(listed, Array.from({ length: total }, (_, index) => index + 1), `the shard matrix is exactly 1..${total}`);
  // The suite's exit status must survive the pipe into the log file.
  const suiteRun = shard.slice(shard.lastIndexOf("\n      - ", SHARD_SUITE.exec(shard)!.index));
  assert.match(suiteRun, /set -o pipefail\n[\s\S]*\| tee /, "the shard step fails when the suite fails although its output is piped");
  for (const [jobName, job] of [["test-shard", shard], ["test-gates", gates]] as const) {
    assert.doesNotMatch(job, /continue-on-error|^ {4}if:/m, `${jobName} is never skipped and cannot fail softly`);
  }

  assert.match(gates, /^ {8}run: npm --prefix cli run test:scope$/m, "the gates job runs the other half of the suite");
  for (const gate of [
    "- run: node scripts/sync-version.mjs --check",
    "- run: node scripts/check_doc_versions.mjs",
    "- run: node scripts/check_requirements.mjs --enforce",
    "- run: node scripts/check_invariants.mjs",
    'node scripts/check_deprecated_lock.mjs "$lockfile"',
    'node cli/scripts/check_no_new_any.mjs --base "$NEXUS_CHANGED_BASE"',
    "make lint",
    "- run: cargo test --locked --manifest-path core/Cargo.toml",
  ]) assert.ok(gates.includes(gate), `the gates job still runs: ${gate}`);
  for (const [jobName, job] of [["test-gates", gates], ["diff coverage", jobSection(ci, "diff-coverage")]] as const) {
    assert.match(job, /if \[ -z "\$base" \]; then[\s\S]*exit 1/m, `${jobName} fails closed when its changed-file base is unavailable`);
    assert.doesNotMatch(job, /base="\$\(git rev-parse --verify HEAD\^\{commit\}\)"/, `${jobName} does not substitute HEAD when the event has no base`);
    assert.match(job, /'HEAD\^2\^\{commit\}'/, `${jobName} quotes the merge-parent revision expression`);
    assert.match(job, /'HEAD\^1\^\{commit\}'/, `${jobName} quotes the base-parent revision expression`);
  }
  assert.ok(shard.includes("- run: cargo build --locked --release --manifest-path core/Cargo.toml --bin harness-core --bin nexus-tui"), "every leg builds the release core the suite drives");
});

test("the CI packaging job leaves the suite to the gates and shard legs, which the required test-matrix checks stand for", () => {
  const ci = read("ci.yml");
  const packaging = jobSection(ci, "linux-x86_64");
  // The suite ran here a third time (24 of the job's 33 minutes) on the commit test-shard already covers on Node 22.
  for (const repeated of [WHOLE_SUITE, "test:cli", "make lint", "cargo test"]) {
    assert.ok(!packaging.includes(`${repeated}\n`) && !new RegExp(`run: .*${repeated}`).test(packaging), `linux-x86_64 does not repeat: ${repeated}`);
  }
  // What only this job establishes: dependency policy, a reproducible package, and a package that installs and starts.
  for (const step of [
    "- run: cargo deny --manifest-path core/Cargo.toml --config deny.toml check licenses advisories",
    "- run: bash scripts/security_gates.sh",
    '- run: bash scripts/package-linux.sh "v${{ steps.release-version.outputs.version }}" "$RUNNER_TEMP/dist"',
    '- run: bash scripts/package-linux.sh "v${{ steps.release-version.outputs.version }}" "$RUNNER_TEMP/repro-check"',
    "- run: cmp \"$RUNNER_TEMP/dist/SHA256SUMS\" \"$RUNNER_TEMP/repro-check/SHA256SUMS\"",
    "- run: bash scripts/smoke-package.sh ",
    "- run: bash scripts/installer-smoke.sh ",
  ]) assert.ok(packaging.includes(step), `linux-x86_64 still runs: ${step}`);
  assert.doesNotMatch(packaging, /continue-on-error|^ {4}if:/m, "the packaging job is never skipped and cannot fail softly");
  // The release itself is still gated on the whole suite in the job that builds what is published.
  assert.ok(jobSection(read("release.yml"), "package").includes(WHOLE_SUITE), "release.yml runs the whole suite before publishing");
});

test("the shard legs reuse a core build that only a push run can write, and still run the build command", () => {
  const shard = jobSection(read("ci.yml"), "test-shard");
  const build = shard.indexOf("- run: cargo build --locked --release --manifest-path core/Cargo.toml --bin harness-core --bin nexus-tui");
  const restore = shard.indexOf("uses: actions/cache/restore@");
  const save = shard.indexOf("uses: actions/cache/save@");
  assert.ok(restore >= 0 && restore < build && build < save, "restore, then the locked build, then save");
  // The build is never skipped on a cache hit: cargo decides what is reusable, not the workflow.
  assert.doesNotMatch(shard.slice(build - 200, build), /if:/);
  // A cache written by a pull-request run could be read by a later run of the same PR with different code.
  const saveStep = shard.slice(shard.lastIndexOf("\n      - ", save), save);
  assert.match(saveStep, /if: \$\{\{ github\.event_name == 'push' && /, "only push runs write the cache");
  assert.match(shard, /key: core-release-\$\{\{ runner\.os \}\}-\$\{\{ hashFiles\('rust-toolchain\.toml'\) \}\}-\$\{\{ hashFiles\('core\/Cargo\.lock'\) \}\}\n/, "the key names the toolchain and the lockfile, with no fallback key");
  assert.doesNotMatch(shard, /restore-keys/);
  assert.doesNotMatch(jobSection(read("ci.yml"), "linux-x86_64"), /core\/target/, "the package is never built from cached artifacts");
  assert.doesNotMatch(read("release.yml"), /core\/target\n|actions\/cache\/restore/, "nor is the published one");
});

test("macOS unit tests launch the release core built in the isolated Cargo target directory", () => {
  const macos = jobSection(read("ci.yml"), "macos-arm64");
  const runUnit = macos.indexOf("npm --prefix cli run test:unit");
  assert.ok(runUnit >= 0, "the macOS job runs the unit tier");
  assert.match(
    macos,
    /run: NEXUS_CORE_BIN="\$CARGO_TARGET_DIR\/release\/harness-core" npm --prefix cli run test:unit/,
    "the bridge uses the core binary built under CARGO_TARGET_DIR instead of silently falling back to cargo run",
  );
});

test("the required test-matrix checks fail unless every gate and every shard leg succeeded", () => {
  const ci = read("ci.yml");
  const aggregate = jobSection(ci, "test-matrix");
  // Check names `test-matrix (22)` and `test-matrix (24)` come from the job id and this matrix; a `name:` would change them.
  assert.match(aggregate, /^ {8}node: \[22, 24\]$/m);
  assert.doesNotMatch(aggregate, /^ {4}name:/m);
  assert.match(aggregate, /^ {4}needs: \[linux-preflight, test-gates, test-shard, diff-coverage, critical-mutation, macos-arm64, macos-arm64-retry-1, macos-arm64-retry-2\]$/m);
  // A skipped required check counts as passing, so the job must run whatever happened to the jobs it needs.
  assert.match(aggregate, /^ {4}if: \$\{\{ always\(\) \}\}$/m);
  assert.doesNotMatch(aggregate, /continue-on-error/);
  assert.match(aggregate, /PREFLIGHT_RESULT: \$\{\{ needs\.linux-preflight\.result \}\}/);
  assert.match(aggregate, /GATES_RESULT: \$\{\{ needs\.test-gates\.result \}\}/);
  assert.match(aggregate, /SHARDS_RESULT: \$\{\{ needs\.test-shard\.result \}\}/);
  assert.match(aggregate, /MUTATION_RESULT: \$\{\{ needs\.critical-mutation\.result \}\}/);
  assert.match(aggregate, /COVERAGE_RESULT: \$\{\{ needs\.diff-coverage\.result \}\}/);
  assert.match(aggregate, /MACOS_RESULT: \$\{\{ needs\.macos-arm64\.result \}\}/);
  assert.match(aggregate, /run: node scripts\/ci\/macos_policy\.mjs enforce-aggregate/);
  const coverage = jobSection(ci, "diff-coverage");
  assert.match(coverage, /^ {4}name: diff coverage$/m, "changed-line coverage is a named required job");
  assert.match(coverage, /diff_coverage\.mjs --lcov cli\/coverage\/unit-lcov\.info --base "\$NEXUS_CHANGED_BASE" --min 6\.37/);
  assert.match(coverage, /Cannot resolve changed-file base for event \$GITHUB_EVENT_NAME/);
  assert.doesNotMatch(coverage, /base="\$\(git rev-parse --verify HEAD/ , "manual runs cannot substitute HEAD for a missing event base");
  assert.match(ci, /^ {2}linux-x86_64:$/m, "the packaging check keeps its name");
});

test("superseded pull-request runs are cancelled, push runs never are, and every CI job has a timeout", () => {
  const ci = read("ci.yml");
  assert.match(ci, /^concurrency:\n {2}group: ci-\$\{\{ github\.event_name == 'pull_request' && format\('pr-\{0\}', github\.event\.pull_request\.number\) \|\| format\('run-\{0\}', github\.run_id\) \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m);
  const names = [...ci.slice(ci.indexOf("\njobs:")).matchAll(/^ {2}([a-zA-Z0-9_-]+):$/gm)].map((match) => match[1]);
  assert.deepEqual(names, ["linux-preflight", "test-gates", "test-shard", "macos-arm64", "macos-arm64-proof-1", "macos-arm64-retry-1", "macos-arm64-proof-2", "macos-arm64-retry-2", "critical-mutation", "test-matrix", "linux-x86_64", "diff-coverage"]);
  for (const name of names) assert.match(jobSection(ci, name), /^ {4}timeout-minutes: \d+$/m, `${name} has a job timeout`);
  const checkouts = ci.match(/uses: actions\/checkout@[0-9a-f]{40} # v[\d.]+\n {8}with:\n {10}fetch-depth: 0.*(?:\n {10}ref: [^\n]+)?\n {10}persist-credentials: false/g) ?? [];
  assert.equal(checkouts.length, (ci.match(/uses: actions\/checkout@/g) ?? []).length, "no checkout leaves the token in the clone");
});

test("CI compiles each standalone Rust fuzz target", () => {
  const ci = read("ci.yml");
  const packaging = jobSection(ci, "linux-x86_64");
  assert.match(packaging, /cargo \+nightly-2026-12-10 install cargo-fuzz[^\n]*--version 0\.13\.2/);
  assert.ok(packaging.includes("for target in unified_diff safe_path patch_file; do"), "CI names every fuzz target");
  assert.ok(packaging.includes('cargo +nightly-2026-12-10 fuzz build "$target"'), "CI compiles each fuzz target");
});

test("npm publish targets the CLI package directory rather than the repository root", () => {
  const workflow = read("npm-publish.yml");
  const publishSteps = workflow
    .split(/(?=^      - )/m)
    .filter((step) => step.includes("npm publish --provenance --access public"));

  assert.equal(publishSteps.length, 2, "the workflow dry-runs and publishes exactly once");
  for (const step of publishSteps) {
    assert.match(step, /^ {8}working-directory: cli$/m, "each publish command runs in the CLI package directory");
    assert.match(step, /^ {8}run: npm publish --provenance --access public(?: --dry-run)?$/m);
    assert.doesNotMatch(step, /--prefix\s+cli/, "npm publish does not select the package with --prefix");
  }
});

test("npm publication is manual and accepts stable tags only", () => {
  const workflow = read("npm-publish.yml");
  const triggers = workflow.split(/^permissions:/m)[0];
  assert.match(triggers, /^on:\n {2}workflow_dispatch:$/m, "npm publication requires an explicit manual dispatch");
  assert.doesNotMatch(triggers, /^ {2}push:/m, "release and RC tag pushes do not publish to npm");

  const tagPattern = workflow.match(/grep -Eq '([^']+)'/)?.[1];
  assert.ok(tagPattern, "the workflow validates the requested tag");
  const accepts = (tag: string) => new RegExp(tagPattern).test(tag);
  for (const tag of ["v1.3.1", "v12.34.56"]) assert.equal(accepts(tag), true, tag);
  for (const tag of ["v1.3.1-rc.1", "v1.3.1-rc.10", "v1.3", "1.3.1", "v1.3.1-extra"]) {
    assert.equal(accepts(tag), false, tag);
  }
  assert.match(workflow, /git merge-base --is-ancestor "refs\/tags\/\$PUBLISH_TAG" origin\/main/, "publish target is already in main");
  assert.match(workflow, /node scripts\/sync-version\.mjs --tag "\$PUBLISH_TAG" --check/, "package versions must match the stable tag");
});

test("the release check rejects npm publish --ignore-scripts and publish-job script bypasses", () => {
  assert.deepEqual(checkPublishGuard(root), []);
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-publish-guard-"));
  try {
    fs.mkdirSync(path.join(fixture, ".github", "workflows"), { recursive: true });
    fs.mkdirSync(path.join(fixture, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(fixture, "cli"), { recursive: true });
    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: npm publish --dry-run --ignore-scripts\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /--ignore-scripts/);

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: npm --ignore-scripts publish --dry-run\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /--ignore-scripts/);

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: npm publish --ignore-scripts=\${{ vars.SKIP_SCRIPTS }}\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /--ignore-scripts/, "dynamic values after publish fail closed");

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: npm --ignore-scripts=\${{ vars.SKIP_SCRIPTS }} publish\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /--ignore-scripts/, "dynamic values before publish fail closed");

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: eval \"npm publish --ignore-scripts\"\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /wrapper/, "opaque eval wrappers fail closed");

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: bash -c \"npm --ignore-scripts publish\"\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /wrapper/, "opaque shell -c wrappers fail closed");

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: bash -ec \"npm publish --ignore-scripts\"\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /wrapper/, "combined shell options do not hide opaque commands");

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: node --input-type=module -e \"npm publish --ignore-scripts\"\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /wrapper/, "options before node eval do not hide opaque commands");

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    env:\n      PUBLISH_FLAGS: --ignore-scripts\n    steps:\n      - run: npm publish $PUBLISH_FLAGS\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /variable|dynamic/, "unresolved publish arguments fail closed");

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: |\n          npm config set ignore-scripts true\n          npm publish\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /config/, "runtime npm config mutation fails closed");

    fs.writeFileSync(path.join(fixture, "scripts", "set-npm-config.sh"), "npm config set ignore-scripts true\n");
    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: bash scripts/set-npm-config.sh\n      - run: npm publish\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /config/, "helper scripts cannot mutate npm publish configuration");
    fs.rmSync(path.join(fixture, "scripts", "set-npm-config.sh"));

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: >-\n          npm publish\n          --ignore-scripts --dry-run\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /--ignore-scripts/);

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: |\n          npm publish \\\n            --ignore-scripts --dry-run\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /--ignore-scripts/);

    fs.writeFileSync(path.join(fixture, "cli", "package.json"), JSON.stringify({ scripts: { publish: "npm --ignore-scripts publish" } }));
    assert.match(checkPublishGuard(fixture).join("\n"), /--ignore-scripts/);

    fs.writeFileSync(path.join(fixture, "cli", "package.json"), JSON.stringify({ scripts: {} }));
    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: |\n          npm ci --ignore-scripts\n          npm publish\n");
    assert.deepEqual(checkPublishGuard(fixture), [], "ignore-scripts on npm ci does not bypass the separate npm publish lifecycle");

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: npm publish --ignore-scripts=false\n");
    assert.deepEqual(checkPublishGuard(fixture), [], "an explicit false does not disable lifecycle scripts");

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: npm publish --ignore-scripts=\"false\"\n");
    assert.deepEqual(checkPublishGuard(fixture), [], "a quoted explicit false keeps lifecycle scripts enabled");

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    env:\n      npm_config_ignore_scripts: true\n    steps:\n      - run: npm publish\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /ignore-scripts/);

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: npm publish\n  test:\n    env:\n      NPM_CONFIG_IGNORE_SCRIPTS: true\n    steps:\n      - run: npm test\n");
    assert.deepEqual(checkPublishGuard(fixture), [], "an unrelated job's environment does not affect publication");

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    env:\n      NPM_CONFIG_IGNORE_SCRIPTS: \${{ vars.SKIP_SCRIPTS }}\n    steps:\n      - run: npm publish\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /ignore-scripts/, "dynamic values fail closed");

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    env:\n      NPM_CONFIG_IGNORE_SCRIPTS: false\n    steps:\n      - run: npm publish\n");
    assert.deepEqual(checkPublishGuard(fixture), [], "an explicit false environment value keeps lifecycle scripts enabled");

    fs.writeFileSync(path.join(fixture, ".github", "workflows", "publish.yml"), "jobs:\n  publish:\n    steps:\n      - run: npm publish\n");
    fs.writeFileSync(path.join(fixture, "cli", ".npmrc"), "ignore-scripts=true\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /\.npmrc/);

    fs.writeFileSync(path.join(fixture, "cli", ".npmrc"), "ignore-scripts=${NPM_IGNORE_SCRIPTS}\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /\.npmrc/, "dynamic npmrc values fail closed");

    fs.writeFileSync(path.join(fixture, "cli", ".npmrc"), "ignore-scripts=false\n");
    assert.deepEqual(checkPublishGuard(fixture), [], "an explicit false in npmrc leaves lifecycle scripts enabled");
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test("the npm package exposes the documented nexus command and preserves the harness alias", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "cli/package.json"), "utf8"));
  assert.equal(manifest.bin.nexus, "./bin/nexus.js");
  assert.equal(manifest.bin.harness, "./bin/nexus.js");
});

test("the publish guard still sees a publish step after an indented comment, behind a quoted or anchored job key, and outside workflows", () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-publish-guard-scope-"));
  const workflow = path.join(fixture, ".github", "workflows", "publish.yml");
  try {
    fs.mkdirSync(path.dirname(workflow), { recursive: true });
    const cases: Array<[string, string]> = [
      ["a comment at column 0 inside the job", "jobs:\n  publish:\n    steps:\n      - run: npm ci\n# note\n      - run: npm publish --ignore-scripts\n"],
      ["a comment at column 2 inside the job", "jobs:\n  publish:\n    steps:\n      - run: npm ci\n  # note\n      - run: npm publish --ignore-scripts\n"],
      ["a double-quoted job key", "jobs:\n  \"publish\":\n    steps:\n      - run: npm publish --ignore-scripts\n"],
      ["a single-quoted job key", "jobs:\n  'publish':\n    steps:\n      - run: npm publish --ignore-scripts\n"],
      ["an anchored job key", "jobs:\n  publish: &release\n    steps:\n      - run: npm publish --ignore-scripts\n"],
    ];
    for (const [label, text] of cases) {
      fs.writeFileSync(workflow, text);
      assert.match(checkPublishGuard(fixture).join("\n"), /--ignore-scripts/, label);
    }
    fs.writeFileSync(workflow, "jobs:\n  build:\n    steps:\n      - run: npm ci\n  # note\n  other:\n    steps:\n      - run: echo ok\n");
    assert.deepEqual(checkPublishGuard(fixture), [], "a comment between jobs is not a publish");
    fs.rmSync(workflow);

    fs.writeFileSync(path.join(fixture, "package.json"), JSON.stringify({ scripts: { release: "npm publish --ignore-scripts" } }));
    assert.match(checkPublishGuard(fixture).join("\n"), /package\.json.*--ignore-scripts/, "root package.json scripts are scanned");
    fs.rmSync(path.join(fixture, "package.json"));
    fs.writeFileSync(path.join(fixture, "Makefile"), "publish:\n\tnpm publish --ignore-scripts\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /Makefile.*--ignore-scripts/, "the Makefile is scanned");
    fs.rmSync(path.join(fixture, "Makefile"));
    fs.mkdirSync(path.join(fixture, ".github", "actions", "pub"), { recursive: true });
    fs.writeFileSync(path.join(fixture, ".github", "actions", "pub", "action.yml"), "runs:\n  using: composite\n  steps:\n    - run: npm publish --ignore-scripts\n      shell: bash\n");
    assert.match(checkPublishGuard(fixture).join("\n"), /actions.*--ignore-scripts/, "composite actions are scanned");
  } finally { fs.rmSync(fixture, { recursive: true, force: true }); }
});

test("release notes survive version-only promotion", () => {
  const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const stable = version.replace(/-rc\.\d+$/, "");
  for (const tag of new Set([version, stable])) {
    const notes = path.join(root, "docs", "releases", `v${tag}.md`);
    assert.ok(fs.lstatSync(notes, { throwIfNoEntry: false })?.isFile(), "missing release notes for version-only promotion");
    assert.ok(fs.readFileSync(notes, "utf8").trim().length > 0, "release notes are empty");
  }
});

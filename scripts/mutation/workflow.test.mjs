import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const read = name => fs.readFileSync(new URL("../../.github/workflows/" + name, import.meta.url), "utf8");
function job(text, name) {
  const match = text.match(new RegExp("^  " + name + ":\\n([\\s\\S]*?)(?=^  [\\w-]+:|$(?![\\s\\S]))", "m"));
  return match?.[1] ?? "";
}
// The mutated code runs only after HOME and the XDG directories point to a new directory.
const throwawayHome = /"HOME=\$home" "XDG_CONFIG_HOME=\$home\/\.config" "XDG_CACHE_HOME=\$home\/\.cache" >> "\$GITHUB_ENV"[\s\S]*run: node --test scripts\/mutation[\s\S]*run: node scripts\/mutation\/run\.mjs/;
test("critical mutation qualification is required by the aggregate", () => {
  const ci = read("ci.yml");
  const mutation = job(ci, "critical-mutation");
  const aggregate = job(ci, "test-matrix");
  assert.match(mutation, /run: node scripts\/mutation\/run\.mjs/);
  assert.match(mutation, throwawayHome);
  assert.doesNotMatch(mutation, /continue-on-error|^    if:/m);
  assert.match(aggregate, /^    needs: .*critical-mutation/m);
  assert.match(mutation, /run: node scripts\/mutation\/ci_run\.mjs/);
  assert.match(aggregate, /MUTATION_RESULT: \$\{\{ needs\.critical-mutation\.result \}\}/);
  assert.match(aggregate, /run: node scripts\/ci\/macos_policy\.mjs enforce-aggregate/);
  assert.doesNotMatch(aggregate, /continue-on-error/);
});
test("scheduled qualification runs the complete gate on both supported Node versions", () => {
  const scheduled = read("mutation-scheduled.yml");
  assert.match(scheduled, /schedule:/);
  assert.match(scheduled, /node: \[22, 24\]/);
  assert.match(scheduled, /run: node scripts\/mutation\/run\.mjs/);
  assert.match(scheduled, /run: node scripts\/mutation\/ci_run\.mjs/);
  assert.match(scheduled, throwawayHome);
  assert.doesNotMatch(scheduled, /continue-on-error|--diagnostic/);
});

test("dispatch validates workflow pins even when the selected ref predates the tests", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-"));
  const options = { cwd: repo, encoding: "utf8", env: { HOME: repo, PATH: process.env.PATH, TMPDIR: repo,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } };
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args], options);
  try {
    git("init", "-q");
    git("commit", "-qm", "older ref", "--allow-empty");
    const files = ["cli/test/macos_ci.test.ts", "cli/test/release_workflow_parity.test.ts"];
    for (const file of [...files, "scripts/ci/macos_policy.test.mjs", "scripts/check_npm_publish_guard.mjs",
      ".github/workflows/ci.yml", "scripts/mutation/ci_verdict.mjs", "cli/package.json", "package.json", "docs/releases/v9.9.9.md"]) {
      const target = path.join(repo, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.endsWith(".json") ? "{}" : "console.log(" + JSON.stringify("executed " + file) + ");");
    }
    git("add", ".");
    git("commit", "-qm", "workflow revision");
    options.env.GITHUB_SHA = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", "--detach", "HEAD^");
    assert.equal(fs.existsSync(path.join(repo, "cli")), false);
    const step = job(read("ci.yml"), "linux-preflight").split("Validate the macOS and release workflow pins\n        run: |\n")[1];
    assert.ok(step);
    const output = execFileSync("bash", ["-eo", "pipefail", "-c", step], options);
    for (const file of files) assert.ok(output.includes("executed " + file), file);
    const policy = fs.readdirSync(repo).find(name => fs.existsSync(path.join(repo, name, "cli/package.json")));
    assert.ok(policy);
    for (const file of ["package.json", "docs/releases/v9.9.9.md"]) {
      assert.ok(fs.existsSync(path.join(repo, policy, file)), "missing promotion input " + file);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

function assertEvaluatorControls(gates) {
  assert.match(gates, /^        node: \[22, 24\]$/m);
  assert.doesNotMatch(gates, /^ +(?:exclude|include):/m, "the matrix must keep both Node versions");
  const lines = gates.split("\n");
  const command = '          python3 -I scripts/mutation/evaluator_workers.py "$GITHUB_SHA"';
  const index = lines.indexOf(command);
  assert.ok(index > 2, "evaluator transport controls absent");
  assert.equal(lines[index - 1], '          export NEXUS_CORE_BIN="$GITHUB_WORKSPACE/core/target/debug/harness-core"');
  assert.equal(lines[index - 2], '          cargo build --locked --manifest-path core/Cargo.toml --bin harness-core');
  assert.equal(lines[index - 3], "        run: |");
  assert.match(lines[index - 4], /^      - name: /);
  // YAML allows the other keys of the step after its script too.
  const following = lines.slice(index + 1).find(line => line.trim());
  assert.ok(following === undefined || following.startsWith("      - "), "the evaluator step has another key");
  // The whole step, up to the next one, so that no condition can be added to it.
  const shutdown = '      - name: Require terminal shutdown controls\n        run: python3 -I scripts/mutation/tui_shutdown.py "$GITHUB_SHA"\n      - ';
  assert.ok(gates.includes(shutdown), "terminal shutdown controls absent or changed");
  assert.doesNotMatch(gates, /continue-on-error|^    if:/m);
}

test("both required Linux gate jobs enforce evaluator worker and terminal shutdown controls", () => {
  const gates = job(read("ci.yml"), "test-gates");
  assertEvaluatorControls(gates);
  const command = '          python3 -I scripts/mutation/evaluator_workers.py "$GITHUB_SHA"\n';
  const name = "      - name: Require evaluator transport controls with the matching worker\n";
  const shutdown = '        run: python3 -I scripts/mutation/tui_shutdown.py "$GITHUB_SHA"\n';
  const weakened = {
    "terminal step skipped": [shutdown, shutdown + "        if: false\n"],
    "terminal step unable to fail": [shutdown, shutdown.trimEnd() + " || true\n"],
    "skipped after its script": [command, command + "        if: false\n"],
    "skipped before its script": [name, name + "        if: false\n"],
    "excluded Node version": ["        node: [22, 24]\n", "        node: [22, 24]\n        exclude:\n          - node: 24\n"],
  };
  for (const [what, [from, to]] of Object.entries(weakened)) {
    assert.ok(gates.includes(from), what);
    assert.throws(() => assertEvaluatorControls(gates.replace(from, () => to)), { name: "AssertionError" }, what);
  }
});

// The whole step, up to the next one. Its only condition picks the one shard that runs it, on both Node versions.
const accountControls = `      - name: Require the controls that stop sandboxes of the evaluator account
        # One shard does it, here and not in test-gates, because only these runners have the account.
        if: matrix.shard == 1
        run: |
          export NEXUS_CORE_BIN="$GITHUB_WORKSPACE/core/target/release/harness-core"
          python3 -I scripts/mutation/evaluator_workers.py "$GITHUB_SHA" nexus-eval
      - `;

test("a test shard on each Node version enforces the evaluator account's stop controls", () => {
  const shards = job(read("ci.yml"), "test-shard");
  assert.match(shards, /^        node: \[22, 24\]\n        shard: \[1, 2, 3, 4\]$/m);
  assert.doesNotMatch(shards, /continue-on-error|^ +(?:exclude|include):|^    if:/m);
  assert.ok(shards.includes(accountControls), "evaluator account controls absent or changed");
});

import { judgeIndependenceImpl } from "../src/core/completion_oracle.js";
import { spawnSync } from "node:child_process";
import { afterToolCall, type ExecutedToolCall } from "../src/core/tool_pipeline.js";
import { createLedger } from "../src/core/objective.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  hasExecutedTests,
  isFilteredVerifierCommand,
  isVerifierDeliverableBound,
  discoverVerifier,
  extractPathTokens,
} from "../src/tester.js";
import { ApplicationCore } from "../src/core/app.js";
import { SidecarServer } from "../src/sidecar.js";
import { DEFAULT_CONTINUATION, HarnessConfig } from "../src/types.js";
import { startGateway, makeRepo, makeHome, Reply } from "./helpers/fixtures.js";

test("a node test glob binds the baseline files it names and not the rest of the tree", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-glob-bind-"));
  fs.writeFileSync(path.join(root, "slugify.js"), "exports.slugify = (t) => t;\n");
  const slug = 'const { slugify } = require("../slugify.js");\n';
  const nested = 'const { slugify } = require("../../slugify.js");\n';
  const tests = new Map([
    ["test/slugify.test.js", slug],
    ["test/other.test.js", 'const test = require("node:test");\n'],
    ["test/nested/slugify.test.js", nested],
  ]);
  const report = "# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n";
  const scope = new Set(["slugify.js"]);
  const onlyNested = new Map([
    ["test/other.test.js", 'const test = require("node:test");\n'],
    ["test/nested/slugify.test.js", nested],
  ]);
  try {
    const bound = (command: string, baseline = tests) => isVerifierDeliverableBound(root, ["slugify.js"], command, report, scope, baseline);
    assert.equal(bound("node --test test/*.test.js"), true);
    assert.equal(bound("env -u NODE_TEST_CONTEXT node --test test/*.test.js"), true);
    assert.equal(bound("node --test 'test/slug*.test.js'"), true);
    assert.equal(bound("node --test test/other*.test.js"), false);
    assert.equal(bound("node --test test/*.test.js", onlyNested), false);
    assert.equal(bound("node --test test/nested/*.test.js", onlyNested), true);
    assert.equal(bound("node --test test/nested/", onlyNested), true);
    assert.equal(bound("node --test --test-name-pattern=slug test/*.test.js"), false);
    assert.equal(isFilteredVerifierCommand("node --test test/*.test.js"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("explicit runner targets and unknown selection syntax never qualify as a full suite", () => {
  for (const command of [
    "node --test test/other.test.mjs", "node --test --test-shard=1/2", "node --test 'test/*.mjs'",
    "cargo test --test integration", "cargo test --test=other", "cargo test --lib",
    "pytest tests/test_other.py", "python -m pytest -q tests/unit",
  ]) assert.equal(isFilteredVerifierCommand(command), true, command);
  for (const command of [
    "node --test", "node --test --test-reporter=tap",
    "cargo test --workspace", "cargo test --manifest-path core/Cargo.toml", "cargo test --manifest-path=core/Cargo.toml",
    "pytest",
  ]) {
    assert.equal(isFilteredVerifierCommand(command), false, command);
  }
});

test("Node selection and file wrappers constrain the recorded verifier attempt", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-selected-"));
  const product = "test/product.test.mjs";
  const other = "test/other.test.mjs";
  const marker = path.join(root, "ran");
  const tests = new Map([
    [product, `import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { value } from "../product.mjs";
test("product case", () => writeFileSync("ran", value));`],
    [other, 'import { test } from "node:test"; test("other case", () => {});'],
    ["test/empty.test.mjs", ""],
    ["test/skip.test.mjs", 'import { test } from "node:test"; test.skip("skip case", () => {});'],
  ]);
  const scope = new Set(["product.mjs"]);
  const env = { ...process.env, NO_COLOR: "1" };
  delete env.NODE_TEST_CONTEXT;
  delete env.FORCE_COLOR;
  try {
    fs.mkdirSync(path.join(root, "test"));
    fs.writeFileSync(path.join(root, "product.mjs"), 'export const value = "ok";');
    for (const [file, text] of tests) fs.writeFileSync(path.join(root, file), text);
    for (const reporter of ["tap", "spec"]) {
      const cases: [string[], boolean, boolean][] = [
        [[other], true, false],
        [[product], true, true],
        [[], true, true],
        [["--test-name-pattern=missing", product], false, false],
        [["--test-name-pattern=product", product], true, true],
        [["--test-name-pattern=other", product, other], true, false],
        [["test/empty.test.mjs"], false, false],
        [["test/skip.test.mjs"], false, false],
      ];
      for (const [selection, executed, bound] of cases) {
        fs.rmSync(marker, { force: true });
        const args = ["--test", "--test-reporter=" + reporter, ...selection];
        const command = "node " + args.join(" ");
        const run = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 15000 });
        assert.equal(run.status, 0, command + run.stderr);
        const report = run.stdout;
        assert.equal(fs.existsSync(marker), bound, command);
        assert.equal(hasExecutedTests(report), executed, command + report);
        assert.equal(isVerifierDeliverableBound(root, [], command, report, scope, tests), bound, command + report);

        const objective = createLedger("Verify product");
        await afterToolCall({
          objective, config: { workspace: root }, durable: true, modifiedFiles: new Set(),
          changeBaseline: { tests, trustedDeliverables: scope },
          verifierState: () => ({ inputs: "baseline" }),
          pluginManager: { notifyToolResult() {} }, ui: { stopSpinner() {}, printToolResult() {} },
          turnRemovedObservations: new Set(),
        }, {
          call: { id: "run", type: "function", function: { name: "run_tests", arguments: "{}" } },
          currentStep: 1, toolName: "run_tests", args: {}, dispatch: 1,
          receipt: { success: true, durationMs: 1, output: JSON.stringify({ command, report, passed: true }) },
        } as ExecutedToolCall);
        const attempt = objective.verification.at(-1);
        assert.equal(attempt?.filtered, selection.length > 0, command);
        assert.equal(attempt?.status, executed ? "PASSED" : "FAILED", command);
        assert.equal(attempt?.isDeliverableBound, bound, command);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("independence requires an executed case in a complete runner report", async () => {
  const tap = (passed: number, skipped: number) =>
    `# tests ${passed + skipped}\n# suites 0\n# pass ${passed}\n# fail 0\n# cancelled 0\n# skipped ${skipped}\n# todo 0\n`;
  const skip = "Ran 1 test in 0.001s\n\nOK (skipped=1)\n";
  const pass = "Ran 1 test in 0.001s\n\nOK\n";
  const cases: [string, boolean][] = [
    [skip + skip, false], [skip + pass, true], [pass + skip, true],
    [skip + "Ran 2 tests in 0.002s\n\nOK (skipped=1, expected failures=1)", true],
    [skip + "Ran 1 test in 0.001s\n", false],
    [tap(0, 1) + tap(1, 0), true], [tap(1, 0) + tap(0, 1), true],
    [(tap(0, 0) + tap(1, 0)).replaceAll("\n", "\r\n"), true],
    [tap(0, 0) + tap(0, 1), false],
    [tap(0, 1) + "# tests 1\n# suites 0\n# pass 1\n", false],
    ["ok 1 - test/empty.test.mjs\n" + tap(1, 0) + tap(1, 0), true],
    ["2 passed in 0.01s", true], ["2 passed, 1 warning in 0.12s", true],
    ["1 failed, 2 skipped in 1.00s", true], ["1 skipped in 0.12s", false],
    ["no tests ran in 0.03s", false], ["He said 2 passed in 0.01s", false],
    ["2 passed in 0.01s according to the log", false],
    ["==== 1 passed in 0.03s ====", true],
  ];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-reports-"));
  try {
    fs.writeFileSync(path.join(root, "test.js"), "// edited");
    const makefile = "test:\n\ttrue\n";
    fs.writeFileSync(path.join(root, "Makefile"), makefile);
    for (const [report, executed] of cases) {
      assert.equal(hasExecutedTests(report), executed, report);
      // Force the baseline-copy path. Isolate execution evidence from exit status.
      const decision = await judgeIndependenceImpl.call({
        config: { workspace: root },
        changeBaseline: {
          command: "make test", failed: true,
          tests: new Map([["test.js", "// before"]]),
          verifier: new Map([["Makefile", makefile]]),
        },
        ensureVerifierApproved: async () => true,
        activity() {},
        bridge: { executeTool: async () => ({ success: true, output: JSON.stringify({ exit_code: 0, stdout: report }) }) },
      }, "make test", 5);
      assert.equal(decision.independent, executed, report);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ACC-VER-04: multi-runner hasExecutedTests recognizes real runs and rejects spoof / all-skipped", () => {
  // node:test
  assert.equal(
    hasExecutedTests("ℹ tests 5\nℹ suites 0\nℹ pass 0\nℹ fail 0\nℹ cancelled 0\nℹ skipped 5\nℹ todo 0"),
    false,
    "node:test all skipped should be false"
  );
  assert.equal(hasExecutedTests("ℹ tests 1\nℹ pass 1"), true, "node:test 1 pass should be true");
  assert.equal(hasExecutedTests("ℹ tests 1"), true, "node:test 1 test without pass line should be true");
  assert.equal(
    hasExecutedTests("# tests 2\n# suites 1\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 12.3"),
    true,
    "Node 20 node:test TAP summary should count executed tests"
  );
  assert.equal(
    hasExecutedTests("# tests 3\n# suites 1\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 3\n# todo 0\n# duration_ms 2.1"),
    false,
    "Node 20 node:test TAP summary with only skipped tests should be false"
  );
  assert.equal(
    hasExecutedTests("# tests 2\n# suites 1\n# pass 0\n# fail 0\n# cancelled 2\n# skipped 0\n# todo 0\n# duration_ms 2.1"),
    false,
    "Node 20 node:test TAP summary with only cancelled tests should be false"
  );
  assert.equal(
    hasExecutedTests("# tests 0\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1.0"),
    false,
    "Node 20 node:test TAP summary with zero tests should be false"
  );

  // jest
  assert.equal(
    hasExecutedTests("Tests:       5 skipped, 5 total\nTest Suites: 1 skipped, 0 of 1 total"),
    false,
    "jest all skipped should be false"
  );
  assert.equal(hasExecutedTests("Tests:       3 passed, 3 total"), true, "jest 3 passed should be true");
  assert.equal(hasExecutedTests("Tests:       1 failed, 2 passed, 3 total"), true, "jest with failures should be true");

  // vitest
  assert.equal(
    hasExecutedTests(" Test Files  1 skipped (1)\n      Tests  5 skipped (5)"),
    false,
    "vitest all skipped should be false"
  );
  assert.equal(
    hasExecutedTests(" Test Files  1 passed (1)\n      Tests  3 passed (3)"),
    true,
    "vitest 3 passed should be true"
  );

  // pytest
  assert.equal(hasExecutedTests("============ 5 skipped in 0.01s ============"), false, "pytest all skipped should be false");
  assert.equal(hasExecutedTests("======= no tests ran in 0.01s ======="), false, "pytest no tests ran should be false");
  assert.equal(hasExecutedTests("======= 1 passed in 0.01s ======="), true, "pytest 1 passed should be true");

  // go test
  assert.equal(hasExecutedTests("?   \texample.com/m\t[no test files]"), false, "go no test files should be false");
  assert.equal(hasExecutedTests("ok  \texample.com/m\t(cached)"), true, "go ok cached should be true");
  assert.equal(hasExecutedTests("ok  \texample.com/m\t0.001s [no tests to run]"), false, "go ok [no tests to run] should be false");
  assert.equal(hasExecutedTests("ok all good"), false, "echo spoof 'ok all good' should be false");
  assert.equal(hasExecutedTests("ok  generated docs"), false, "make printing 'ok  generated docs' should be false");
  assert.equal(hasExecutedTests("--- PASS: TestAdd (0.00s)"), true, "go verbose pass should be true");

  // cargo test
  assert.equal(
    hasExecutedTests("test result: ok. 0 passed; 0 failed; 3 ignored; 0 measured; 0 filtered out"),
    false,
    "cargo 0 passed 3 ignored should be false"
  );
  assert.equal(
    hasExecutedTests("test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out"),
    true,
    "cargo 1 passed should be true"
  );

  // mocha
  assert.equal(hasExecutedTests("  3 passing (10ms)"), true, "mocha 3 passing should be true");
  assert.equal(hasExecutedTests("  0 passing (10ms)"), false, "mocha 0 passing should be false");
});

test("heterogeneous test summaries aggregate independently in either order", () => {
  const skippedNode = "ℹ tests 1\nℹ suites 1\nℹ pass 0\nℹ fail 0\nℹ cancelled 0\nℹ skipped 1\nℹ todo 0";
  const passingPytest = "======= 2 passed in 0.01s =======";
  const passingTap = "# tests 1\n# suites 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1";
  assert.equal(hasExecutedTests(`${skippedNode}\n${passingPytest}`), true);
  assert.equal(hasExecutedTests(`${passingPytest}\n${skippedNode}`), true);
  assert.equal(hasExecutedTests(`${passingTap}\n${skippedNode}`), true);
  assert.equal(hasExecutedTests(`${skippedNode}\n${skippedNode}`), false);
  assert.equal(hasExecutedTests(`${skippedNode}\nno reporter output`), false);
  assert.equal(hasExecutedTests(`${skippedNode}\n======= 1 failed, 2 skipped in 0.01s =======`), true);
});

test("ACC-VER-03: VERIFIED binding requires operator scope and an executed unchanged import", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "a2tester-"));
  try {
    fs.mkdirSync(path.join(d, "src"));
    fs.writeFileSync(path.join(d, "src/a.ts"), "export const a = 1;\n");
    fs.mkdirSync(path.join(d, "test"));
    fs.writeFileSync(path.join(d, "test/a.test.ts"), 'import { a } from "../src/a.ts"; test("a", () => assert.equal(a, 1));\n');
    const out = "ℹ tests 3\nℹ pass 3\n✔ loads src/data.ts fixtures";

    // 1. Coincidental substring: src/a.ts vs src/data.ts
    const boundCoincidence = isVerifierDeliverableBound(d, [path.join(d, "src/a.ts")], "npm test", out);
    assert.equal(boundCoincidence, false, "changed src/a.ts mentioning src/data.ts must not bind");

    // 2. Basename-only match: README.md mentioned as 'see README.md'
    fs.writeFileSync(path.join(d, "README.md"), "# Hello\n");
    const boundReadme = isVerifierDeliverableBound(d, [path.join(d, "README.md")], "npm test", "ℹ tests 1\nℹ pass 1\nsee README.md");
    assert.equal(boundReadme, false, "changed README.md with 'see README.md' in output must not bind");

    // 3. Exact workspace-relative path in output binds
    const boundExact = isVerifierDeliverableBound(d, [path.join(d, "src/a.ts")], "npm test", "ℹ tests 1\nℹ pass 1\nPASS src/a.ts:10:2");
    assert.equal(boundExact, false, "candidate-visible path text cannot declare deliverable scope");
    const originalTest = fs.readFileSync(path.join(d, "test/a.test.ts"), "utf8");
    const baselineTests = new Map([["test/a.test.ts", originalTest]]);
    const boundScopedImport = isVerifierDeliverableBound(d, [path.join(d, "src/a.ts")], "npm test", "ℹ tests 1\nℹ pass 1", new Set(["src/a.ts"]), baselineTests);
    assert.equal(boundScopedImport, true, "a predeclared product file imported by an executed test binds");
    fs.mkdirSync(path.join(d, "other"));
    fs.writeFileSync(path.join(d, "other/a.ts"), "export const a = 0;\n");
    const wrongSameBasename = new Map([["test/a.test.ts", 'import { a } from "../other/a.ts"; test("a", () => assert.equal(a, 1));\n']]);
    assert.equal(
      isVerifierDeliverableBound(d, [path.join(d, "src/a.ts")], "npm test", "ℹ tests 1\nℹ pass 1", new Set(["src/a.ts"]), wrongSameBasename),
      false,
      "a same-basename import from another path does not bind",
    );

    // 4. An empty change list still needs operator scope and a pre-turn import.
    const boundEmpty = isVerifierDeliverableBound(d, [], "npm test", "ℹ tests 1\nℹ pass 1");
    assert.equal(boundEmpty, false, "a generic passing suite without declared scope is only regression evidence");
    const boundEmptyScoped = isVerifierDeliverableBound(d, [], "npm test", "ℹ tests 1\nℹ pass 1", new Set(["src/a.ts"]), baselineTests);
    assert.equal(boundEmptyScoped, true, "a no-change verification unit can bind only the operator-declared product scope");
    const boundFilteredScoped = isVerifierDeliverableBound(
      d,
      [],
      "npm test -- -t unrelated",
      "ℹ tests 1\nℹ pass 1",
      new Set(["src/a.ts"]),
      baselineTests,
    );
    assert.equal(boundFilteredScoped, false, "a filtered pass without evidence the scoped import test ran does not bind");

    // 5. Changed test file that did not run does not bind
    fs.mkdirSync(path.join(d, "test"), { recursive: true });
    fs.writeFileSync(path.join(d, "test/foo.test.ts"), "test('foo', () => {});\n");
    const boundNotRun = isVerifierDeliverableBound(
      d,
      [path.join(d, "test/foo.test.ts")],
      "npm test -- test/bar.test.ts",
      "ℹ tests 1\nℹ pass 1\nPASS test/bar.test.ts"
    );
    assert.equal(boundNotRun, false, "changed test file that was not executed must not bind");

    // 6. A changed test cannot declare itself as the deliverable.
    const boundRan = isVerifierDeliverableBound(
      d,
      [path.join(d, "test/foo.test.ts")],
      "npm test -- test/foo.test.ts",
      "ℹ tests 1\nℹ pass 1\nPASS test/foo.test.ts"
    );
    assert.equal(boundRan, false, "a changed test file cannot establish VERIFIED");

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "a2tester-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "a.ts"), "export const a = 1;\n");
      fs.symlinkSync(outside, path.join(d, "linked"), "dir");
      fs.writeFileSync(path.join(d, "test/linked.test.ts"), 'import { a } from "../linked/a.ts"; test("a", () => assert.equal(a, 1));\n');
      assert.equal(
        isVerifierDeliverableBound(d, [path.join(d, "linked/a.ts")], "npm test", "ℹ tests 1\nℹ pass 1", new Set(["linked/a.ts"]), new Map([["test/linked.test.ts", fs.readFileSync(path.join(d, "test/linked.test.ts"), "utf8")]])),
        false,
        "a deliverable reached through a symlink cannot bind",
      );
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("ACC-VER-03: Python unittest imports bind root-qualified product modules", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-python-binding-"));
  const originalPytestDisablePluginAutoload = process.env.PYTEST_DISABLE_PLUGIN_AUTOLOAD;
  try {
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/slug.py"), "def slugify(text):\n    return text\n");
    fs.mkdirSync(path.join(root, "tests"));
    const target = path.join(root, "src/slug.py");
    const verifier = "python3 tests/test_slug.py -v";
    const output = "Ran 4 tests in 0.01s\n\nOK";
    const scoped = new Set(["src/slug.py"]);

    const fromModule = "from src.slug import slugify\n";
    fs.writeFileSync(path.join(root, "tests/test_slug.py"), fromModule);
    assert.equal(
      isVerifierDeliverableBound(root, [target], verifier, output, scoped, new Map([["tests/test_slug.py", fromModule]])),
      false,
      "a namespace package with unresolved external precedence cannot bind a module",
    );

    fs.writeFileSync(path.join(root, "src/__init__.py"), "");
    fs.writeFileSync(path.join(root, "tests/test_slug.py"), fromModule);
    assert.equal(
      isVerifierDeliverableBound(root, [target], verifier, output, scoped, new Map([["tests/test_slug.py", fromModule]])),
      true,
      "a pre-existing Python from-import of the scoped module binds",
    );

    const directModule = "import src.slug as slug\n";
    assert.equal(
      isVerifierDeliverableBound(root, [target], verifier, output, scoped, new Map([["tests/test_slug.py", directModule]])),
      true,
      "a pre-existing Python module import with an alias binds",
    );

    fs.mkdirSync(path.join(root, "tests/nested"));
    fs.writeFileSync(path.join(root, "tests/nested/test_decoy.py"), "from src.slug import slugify\n");
    const discoveredTest = "import unittest\n\nclass SlugTests(unittest.TestCase):\n    def test_slugify(self):\n        self.assertTrue(True)\n";
    const undiscoveredImport = "from src.slug import slugify\n";
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "python3 -m unittest discover -s tests",
        "Ran 1 test in 0.01s\n\nOK",
        scoped,
        new Map([
          ["tests/test_slug.py", discoveredTest],
          ["tests/nested/test_decoy.py", undiscoveredImport],
        ]),
      ),
      false,
      "an import in a nested non-package test that unittest discovery skips cannot bind a deliverable",
    );
    fs.writeFileSync(path.join(root, "tests/nested/__init__.py"), "");
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "python3 -m unittest discover -s tests",
        "Ran 1 test in 0.01s\n\nOK",
        scoped,
        new Map([
          ["tests/test_slug.py", discoveredTest],
          ["tests/nested/test_decoy.py", undiscoveredImport],
        ]),
      ),
      true,
      "a nested package test selected by unittest discovery may bind its imported deliverable",
    );

    fs.mkdirSync(path.join(root, "tests/unit"), { recursive: true });
    fs.mkdirSync(path.join(root, "tests/ignored"), { recursive: true });
    fs.writeFileSync(path.join(root, "pyproject.toml"), '[tool.pytest.ini_options]\ntestpaths = ["tests/unit"]\n');
    const pytestRealTest = "tests/unit/test_slug.py";
    const pytestIgnoredTest = "tests/ignored/test_decoy.py";
    fs.writeFileSync(path.join(root, pytestRealTest), discoveredTest);
    fs.writeFileSync(path.join(root, pytestIgnoredTest), undiscoveredImport);
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([
          [pytestRealTest, discoveredTest],
          [pytestIgnoredTest, undiscoveredImport],
        ]),
      ),
      false,
      "an import in a Python test outside pytest testpaths cannot bind a deliverable",
    );
    const pytestImportedTest = "from src.slug import slugify\n";
    delete process.env.PYTEST_DISABLE_PLUGIN_AUTOLOAD;
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[pytestRealTest, pytestImportedTest]]),
      ),
      false,
      "pytest bindings fail closed while third-party plugin autoload can alter collection",
    );
    process.env.PYTEST_DISABLE_PLUGIN_AUTOLOAD = "1";
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([
          [pytestRealTest, pytestImportedTest],
          [pytestIgnoredTest, undiscoveredImport],
        ]),
      ),
      true,
      "a root-qualified import in a test under pytest testpaths may bind a deliverable",
    );
    const pytestPluginTest = 'pytest_plugins = ["collection_filter"]\nfrom src.slug import slugify\n';
    assert.equal(
      isVerifierDeliverableBound(root, [target], "pytest", "========================= 1 passed in 0.01s =========================", scoped, new Map([[pytestRealTest, pytestPluginTest]])),
      false,
      "a baseline test module that declares pytest_plugins cannot establish binding",
    );
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([
          [pytestRealTest, pytestImportedTest],
          ["tests/unit/plugin_test.py", pytestPluginTest],
        ]),
      ),
      false,
      "a plugin declaration in any baseline pytest module can alter collection of other tests",
    );

    fs.writeFileSync(path.join(root, "pyproject.toml"), '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n');
    for (const [relative, marker] of [
      ["tests/pyvenv/test_slug.py", "pyvenv.cfg"],
      ["tests/conda/test_slug.py", "conda-meta/history"],
    ] as const) {
      const directory = path.dirname(path.join(root, relative));
      const markerPath = path.join(directory, marker);
      fs.mkdirSync(path.dirname(markerPath), { recursive: true });
      fs.writeFileSync(markerPath, "");
      fs.writeFileSync(path.join(root, relative), pytestImportedTest);
      assert.equal(
        isVerifierDeliverableBound(root, [target], "pytest", "========================= 1 passed in 0.01s =========================", scoped, new Map([[relative, pytestImportedTest]])),
        false,
        `pytest does not recurse into virtual-environment root ${path.dirname(relative)}`,
      );
    }
    for (const [relative, marker] of [
      ["tests/pyvenv-link/test_slug.py", "pyvenv.cfg"],
      ["tests/conda-link/test_slug.py", "conda-meta/history"],
    ] as const) {
      const directory = path.dirname(path.join(root, relative));
      const markerPath = path.join(directory, marker);
      fs.mkdirSync(path.dirname(markerPath), { recursive: true });
      fs.symlinkSync(path.join(root, "src/slug.py"), markerPath);
      fs.writeFileSync(path.join(root, relative), pytestImportedTest);
      assert.equal(
        isVerifierDeliverableBound(root, [target], "pytest", "========================= 1 passed in 0.01s =========================", scoped, new Map([[relative, pytestImportedTest]])),
        false,
        `a symlinked pytest virtual-environment marker remains excluded at ${path.dirname(relative)}`,
      );
    }

    fs.writeFileSync(path.join(root, "pyproject.toml"), '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n');
    for (const [relative, fileName] of [
      ["tests/Test_decoy.py", "Test_decoy.py"],
      ["tests/_darcs/test_decoy.py", "_darcs"],
      ["tests/CVS/test_decoy.py", "CVS"],
      ["tests/cache.egg/test_decoy.py", "*.egg"],
    ] as const) {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, undiscoveredImport);
      assert.equal(
        isVerifierDeliverableBound(root, [target], "pytest", "========================= 1 passed in 0.01s =========================", scoped, new Map([[relative, undiscoveredImport]])),
        false,
        `an import in pytest-excluded ${fileName} path cannot bind a deliverable`,
      );
    }

    const defaultDiscoveryTest = "tests/ignored/test_decoy.py";
    fs.writeFileSync(path.join(root, "pyproject.toml"), '# [tool.pytest.ini_options]\ntestpaths = ["tests/unit"]\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      true,
      "a commented configuration header must not alter pytest's default discovery roots",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), '[tool.pytest]\ntestpaths = ["tests/unit"]\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "an unsupported pyproject pytest table must fail closed",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), 'tool.pytest.ini_options.testpaths = ["tests/unit"]\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "an unsupported dotted pyproject pytest option must fail closed",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), '[tool]\npytest.ini_options.testpaths = ["tests/unit"]\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "a pytest configuration expressed as a relative dotted key under [tool] must fail closed",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), '[tool]\npytest = { ini_options = { testpaths = ["tests/unit"] } }\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "a pytest configuration expressed as an inline table under [tool] must fail closed",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), '[tool.pytest.ini_options]\n"testpaths" = ["tests/unit"]\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "a quoted pytest option name must fail closed instead of using default discovery roots",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), '["tool"."pytest"."ini_options"]\ntestpaths = ["tests/unit"]\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "a quoted equivalent pytest table header must fail closed",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), '[ tool . pytest . ini_options ]\ntestpaths = ["tests/unit"]\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "a noncanonical equivalent pytest table header must fail closed",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), '["tool"."py\\u0074est"."ini_options"]\ntestpaths = ["tests/unit"]\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "a TOML escaped pytest table key must fail closed",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), '["to\\u006fl"."pytest"."ini_options"]\ntestpaths = ["tests/unit"]\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "an escaped TOML tool key that resolves to pytest must fail closed",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), '"to\\u006fl".pytest.ini_options.testpaths = ["tests/unit"]\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "an escaped dotted TOML tool key that resolves to pytest must fail closed",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), '"to\\u006fl" = { pytest = { ini_options = { testpaths = ["tests/unit"] } } }\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "an escaped inline TOML tool key that resolves to pytest must fail closed",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), '[tool.pytest.ini_options]\ntestpaths = """tests/unit"""\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "a TOML multiline testpaths scalar must not introduce empty roots that broaden collection",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), 'tool."py\\u0074est".ini_options.testpaths = ["tests/unit"]\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "an escaped dotted pytest key must fail closed",
    );
    fs.writeFileSync(path.join(root, "pyproject.toml"), '[tool]\n"py\\u0074est" = { ini_options = { testpaths = ["tests/unit"] } }\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[defaultDiscoveryTest, pytestImportedTest]]),
      ),
      false,
      "an escaped pytest key under [tool] must fail closed",
    );
    const escapedTestPath = "tests/\\u0075nit/test_decoy.py";
    fs.mkdirSync(path.dirname(path.join(root, escapedTestPath)), { recursive: true });
    fs.writeFileSync(path.join(root, escapedTestPath), pytestImportedTest);
    fs.writeFileSync(path.join(root, "pyproject.toml"), '[tool.pytest.ini_options]\ntestpaths = ["tests/\\u0075nit"]\n');
    assert.equal(
      isVerifierDeliverableBound(
        root,
        [target],
        "pytest",
        "========================= 1 passed in 0.01s =========================",
        scoped,
        new Map([[escapedTestPath, pytestImportedTest]]),
      ),
      false,
      "an escaped TOML test path must fail closed instead of matching its undecoded spelling",
    );

    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-pytest-parent-config-"));
    try {
      const nestedWorkspace = path.join(parent, "workspace");
      fs.mkdirSync(path.join(nestedWorkspace, "tests"), { recursive: true });
      fs.mkdirSync(path.join(nestedWorkspace, "src"));
      fs.writeFileSync(path.join(parent, "pytest.toml"), 'testpaths = ["unrelated"]\n');
      fs.writeFileSync(path.join(nestedWorkspace, "tests/test_slug.py"), pytestImportedTest);
      fs.writeFileSync(path.join(nestedWorkspace, "src/__init__.py"), "");
      fs.writeFileSync(path.join(nestedWorkspace, "src/slug.py"), "def slugify(text):\n    return text\n");
      assert.equal(
        isVerifierDeliverableBound(
          nestedWorkspace,
          [path.join(nestedWorkspace, "src/slug.py")],
          "pytest",
          "========================= 1 passed in 0.01s =========================",
          new Set(["src/slug.py"]),
          new Map([["tests/test_slug.py", pytestImportedTest]]),
        ),
        false,
        "an ancestor pytest configuration makes static collection resolution fail closed",
      );
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }

    const importedSubmodule = "from src import slug\n";
    assert.equal(
      isVerifierDeliverableBound(root, [target], verifier, output, scoped, new Map([["tests/test_slug.py", importedSubmodule]])),
      false,
      "ambiguous from-package imports do not bind a deliverable",
    );

    fs.writeFileSync(path.join(root, "src/__init__.py"), "slug = 'package attribute'\n");
    assert.equal(
      isVerifierDeliverableBound(root, [target], verifier, output, scoped, new Map([["tests/test_slug.py", importedSubmodule]])),
      false,
      "a package attribute with the same name as a submodule cannot falsely bind that submodule",
    );

    const nonImportText = '# from src.slug import slugify\nmessage = "from src.slug import slugify"\ndoc = """\nfrom src.slug import slugify\n"""\n';
    assert.equal(
      isVerifierDeliverableBound(root, [target], verifier, output, scoped, new Map([["tests/test_slug.py", nonImportText]])),
      false,
      "comments, strings, and docstrings do not establish a Python import",
    );

    const conditionalImport = "if False:\n    from src.slug import slugify\n";
    assert.equal(
      isVerifierDeliverableBound(root, [target], verifier, output, scoped, new Map([["tests/test_slug.py", conditionalImport]])),
      false,
      "an unreachable conditional import does not establish a Python deliverable binding",
    );

    const functionLocalImport = "def test_slugify():\n    from src.slug import slugify\n    assert slugify('x') == 'x'\n";
    assert.equal(
      isVerifierDeliverableBound(root, [target], verifier, output, scoped, new Map([["tests/test_slug.py", functionLocalImport]])),
      false,
      "a function-local import is not assumed to have executed",
    );

    const continuedConditionalImport = "if False: \\\nfrom src.slug import slugify\n";
    assert.equal(
      isVerifierDeliverableBound(root, [target], verifier, output, scoped, new Map([["tests/test_slug.py", continuedConditionalImport]])),
      false,
      "an import continued from an unreachable one-line suite does not bind",
    );

    const continuedTopLevelImport = "from src.slug import \\\n    slugify\n";
    assert.equal(
      isVerifierDeliverableBound(root, [target], verifier, output, scoped, new Map([["tests/test_slug.py", continuedTopLevelImport]])),
      true,
      "an unconditional import continued across physical lines binds",
    );

    const packageModule = path.join(root, "src/slug/__init__.py");
    fs.mkdirSync(path.dirname(packageModule));
    fs.writeFileSync(packageModule, "def slugify(text):\n    return text\n");
    const directImport = "import src.slug as slug\n";
    const directImportMap = new Map([["tests/test_slug.py", directImport]]);
    assert.equal(
      isVerifierDeliverableBound(root, [target], verifier, output, new Set(["src/slug.py"]), directImportMap),
      false,
      "a same-named package takes precedence over slug.py and cannot bind the module file",
    );
    assert.equal(
      isVerifierDeliverableBound(root, [packageModule], verifier, output, new Set(["src/slug/__init__.py"]), directImportMap),
      true,
      "the selected package initializer is the imported deliverable",
    );
  } finally {
    if (originalPytestDisablePluginAutoload === undefined) delete process.env.PYTEST_DISABLE_PLUGIN_AUTOLOAD;
    else process.env.PYTEST_DISABLE_PLUGIN_AUTOLOAD = originalPytestDisablePluginAutoload;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ACC-VER-05: discoverVerifier and run_tests return no verifier for Makefile with only pytest: or empty workspace", async () => {
  const { RustCoreBridge } = await import("../src/tools.js");
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "a2discover-"));
  try {
    // 1. Makefile with only pytest: target
    fs.writeFileSync(path.join(d, "Makefile"), "pytest:\n\tpytest\n");
    assert.equal(discoverVerifier(d), null, "Makefile without test: target should discover no verifier");

    const bridge1 = new RustCoreBridge(d);
    try {
      const res1 = await bridge1.executeTool("run_tests", {});
      assert.equal(res1.success, false);
      assert.match(res1.output, /no verifier/i);
    } finally {
      bridge1.shutdown();
    }

    // 2. Empty directory
    fs.rmSync(path.join(d, "Makefile"));
    assert.equal(discoverVerifier(d), null, "empty directory should discover no verifier");

    const bridge2 = new RustCoreBridge(d);
    try {
      const res2 = await bridge2.executeTool("run_tests", {});
      assert.equal(res2.success, false);
      assert.match(res2.output, /no verifier/i);
    } finally {
      bridge2.shutdown();
    }

    // 3. package.json with test script
    fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ scripts: { test: "jest" } }));
    const v = discoverVerifier(d);
    assert.ok(v, "package.json with test script should discover npm test");
    assert.equal(v?.command, "npm test");
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test("ACC-VER-04: zero-executed test run gives UNVERIFIED NO_TESTS_EXECUTED and keeps obligation", async () => {
  const replies: Reply[] = [
    { kind: "tools", calls: [{ name: "write_file", args: { path: "hello.txt", content: "hello" } }] },
    { kind: "tools", calls: [{ name: "task_completed", args: { summary: "Created hello.txt" } }] },
    { kind: "text", content: "Done." },
  ];
  const gw = await startGateway((n) => replies[Math.min(n - 1, replies.length - 1)]);
  // The repo's test script passes but runs 0 tests (all skipped)
  const repo = makeRepo({
    "package.json": JSON.stringify({
      name: "all-skipped-repo",
      scripts: {
        test: "node -e \"console.log('ℹ tests 5\\nℹ suites 0\\nℹ pass 0\\nℹ fail 0\\nℹ cancelled 0\\nℹ skipped 5\\nℹ todo 0')\"",
      },
    }),
  });
  const home = makeHome();
  const prev = process.env.HOME;
  process.env.HOME = home;
  const app = new ApplicationCore({
    endpoint: gw.url,
    model: "m",
    maxSteps: 10,
    temperature: 0,
    workspace: repo,
    shell: "bash",
    continuation: { ...DEFAULT_CONTINUATION },
    approvalMode: "auto",
    fullAccess: true,
  } as HarnessConfig);

  const events: any[] = [];
  const server = new SidecarServer({
    app,
    mode: "auto",
    write: (l) => events.push(JSON.parse(l)),
    historyFile: path.join(home, "h"),
  });
  server.start();

  try {
    await server.handleLine(JSON.stringify({ v: 1, type: "prompt.submit", id: "t1", text: "Create hello.txt" }));
    await server.idle();
    const resultEvent = events.find((e) => e.type === "turn.result");
    assert.ok(resultEvent, "turn.result event must be emitted");
    assert.equal(resultEvent.turn.execution, "COMPLETED");
    assert.equal(resultEvent.turn.outcome, "UNVERIFIED");
    assert.equal(resultEvent.turn.reason, "NO_TESTS_EXECUTED");
    assert.equal(resultEvent.turn.unverifiedChangesPending, true, "obligation must stay pending");
  } finally {
    await server.handleLine(JSON.stringify({ v: 1, type: "cancel" }));
    await server.idle();
    app.shutdown();
    await gw.close();
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
  }
});

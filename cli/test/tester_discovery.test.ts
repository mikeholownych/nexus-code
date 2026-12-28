import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describeVerifier, discoverVerifier } from "../src/tester.js";

test("pytest projects use the Python module entry point", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-pytest-discovery-"));
  try {
    fs.writeFileSync(path.join(root, "pyproject.toml"), "[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n");

    assert.deepEqual(discoverVerifier(root), {
      command: "python3 -m pytest",
      evidence: "pyproject.toml",
    });
    assert.deepEqual(discoverVerifier(root, "test_add"), {
      command: "python3 -m pytest -k \"test_add\"",
      evidence: "pyproject.toml",
    });
    fs.writeFileSync(path.join(root, "tox.ini"), "[tox]\nenvlist = py312\n");
    const before = describeVerifier(root);
    assert.equal(before?.evidence, "pyproject.toml");
    assert.match(before?.script ?? "", /testpaths = \["tests"\]/);
    fs.writeFileSync(path.join(root, "pyproject.toml"), "[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\naddopts = \"-q\"\n");
    const after = describeVerifier(root);
    assert.notEqual(after?.digest, before?.digest);

    // A configured setup.cfg or tox.ini wins over an unconfigured setup.py/pyproject.toml marker.
    fs.unlinkSync(path.join(root, "pyproject.toml"));
    fs.unlinkSync(path.join(root, "tox.ini"));
    fs.writeFileSync(path.join(root, "setup.py"), "from setuptools import setup\nsetup(name='pkg')\n");
    fs.writeFileSync(path.join(root, "setup.cfg"), "[tool:pytest]\naddopts = -q\n");
    assert.equal(discoverVerifier(root)?.evidence, "setup.cfg");
    assert.equal(describeVerifier(root)?.evidence, "setup.cfg");

    // An unsafe symlinked pytest.ini must fail closed rather than falling through to tox.ini.
    fs.unlinkSync(path.join(root, "setup.py"));
    fs.unlinkSync(path.join(root, "setup.cfg"));
    fs.writeFileSync(path.join(root, "options.ini"), "[pytest]\naddopts = -q\n");
    fs.symlinkSync("options.ini", path.join(root, "pytest.ini"));
    fs.writeFileSync(path.join(root, "tox.ini"), "[pytest]\naddopts = -v\n");
    assert.equal(discoverVerifier(root), null);
    assert.equal(describeVerifier(root, "python3 -m pytest"), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("configured pytest takes precedence over a bare unittest layout", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-python-discovery-"));
  try {
    assert.equal(discoverVerifier(root), null);
    fs.writeFileSync(path.join(root, "test_sample.py"), "def test_sample(): pass\n");
    fs.writeFileSync(path.join(root, "setup.cfg"), "[metadata]\n");
    assert.equal(discoverVerifier(root)?.command, "python3 -m unittest discover");
    for (const [name, section] of [["pytest.ini", "[pytest]"], [".pytest.ini", "[pytest]"], ["tox.ini", "[pytest]"], ["setup.cfg", "[tool:pytest]"]]) {
      const config = path.join(root, name);
      fs.writeFileSync(config, section + "\n");
      assert.deepEqual(discoverVerifier(root), { command: "python3 -m pytest", evidence: name });
      fs.unlinkSync(config);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const pytestProbe = (() => {
  const probeHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-pytest-probe-home-"));
  try {
    return spawnSync("python3", ["-m", "pytest", "--version"], {
      env: { ...process.env, HOME: probeHome, PYTEST_DISABLE_PLUGIN_AUTOLOAD: "1" },
      encoding: "utf8",
      timeout: 10000,
    });
  } finally {
    fs.rmSync(probeHome, { recursive: true, force: true });
  }
})();
const skipPytest = pytestProbe.error || /No module named pytest/i.test(pytestProbe.stderr ?? "") || pytestProbe.status !== 0;

test("pytest discovers top-level functions and preserves failures", { skip: skipPytest }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-pytest-functions-"));
  const home = path.join(root, ".home");
  fs.mkdirSync(home, { recursive: true });
  try {
    fs.writeFileSync(path.join(root, "pytest.ini"), "[pytest]\n");
    fs.writeFileSync(path.join(root, "test_example.py"), "def test_good(): pass\ndef test_bad(): assert False\n");
    for (const name of ["good", "bad"]) {
      const run = spawnSync(discoverVerifier(root, name)!.command, {
        cwd: root, env: { ...process.env, HOME: home, PYTEST_DISABLE_PLUGIN_AUTOLOAD: "1" }, shell: true, encoding: "utf8", timeout: 15000,
      });
      assert.equal(run.status, name === "good" ? 0 : 1, run.stdout + run.stderr);
      assert.match(run.stdout, name === "good" ? /1 passed/ : /1 failed/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("npm passes name filters to the selected runner in root and nested packages", () => {
  for (const dir of ["", "cli"]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-node-discovery-"));
    const home = path.join(root, ".home");
    const pkg = path.join(root, dir);
    const manifest = path.join(pkg, "package.json");
    const marker = path.join(pkg, "ran");
    const command = dir ? "npm --prefix cli test" : "npm test";
    const script = (test: string) => fs.writeFileSync(manifest, JSON.stringify({ scripts: { test } }));
    try {
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(pkg, { recursive: true });
      script("node --test");
      assert.equal(discoverVerifier(root)?.command, command);
      fs.writeFileSync(path.join(pkg, "sample.test.cjs"), `
const { test } = require("node:test");
for (const name of ["other", "selected"]) test(name, () => require("node:fs").appendFileSync("ran", name));`);
      for (const name of ["selected", "absent"]) {
        const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, npm_config_offline: "true" };
        delete env.NODE_TEST_CONTEXT;
        const run = spawnSync(discoverVerifier(root, name)!.command, { cwd: root, shell: true, env, encoding: "utf8", timeout: 15000 });
        assert.equal(run.status, 0, run.stderr);
        assert.equal(fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "", name === "selected" ? name : "");
        fs.rmSync(marker, { force: true });
      }
      script("vitest run");
      assert.equal(discoverVerifier(root, "selected")?.command, command + ' -- -t "selected"');
      for (const unsupported of ["node --test sample.test.cjs", "node custom-runner.js", "node --test && echo done"]) {
        script(unsupported);
        assert.throws(() => discoverVerifier(root, "selected"), /filtering is unavailable/);
        assert.equal(discoverVerifier(root)?.command, command);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

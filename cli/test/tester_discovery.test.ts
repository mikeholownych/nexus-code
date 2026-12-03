import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { discoverVerifier } from "../src/tester.js";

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
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
